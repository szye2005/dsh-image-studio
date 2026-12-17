/**
 * HTTP 传输层：默认恒定直连，线路可以单独声明代理。
 *
 * 为什么不用全局 fetch：DSH 跑在 Electron 里，主进程的 fetch 走 Chromium 网络栈，
 * 会吃系统/环境代理（这台机器上 HTTP_PROXY=127.0.0.1:10809，代理规则对部分中转站不生效，
 * 于是 `fetch failed`，但直连明明是 200）。这里用 node:http(s) 自己发请求并 `agent: false`，
 * 中转站可不可达只取决于网络本身。
 *
 * 但有些中转站反过来——直连不通、只有走代理才通。所以 requestBuffer 支持 options.proxy
 * （如 http://127.0.0.1:7890）：https 目标先让代理开 CONNECT 隧道再在其上做 TLS，
 * http 目标按绝对 URL 转给代理。不填 proxy 就还是直连，两条路各走各的。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https'
import { connect as tlsConnect } from 'node:tls'

/** 把底层网络错误翻译成人话（顺手保留 code 方便排查）。 */
export function describeNetworkError(error) {
  const code = error?.code ?? ''
  const message = String(error?.message ?? error)
  if (code === 'ENOTFOUND' || /getaddrinfo/i.test(message)) return `域名解析失败（ENOTFOUND）：${message}`
  if (code === 'ECONNREFUSED') return `对方拒绝连接（ECONNREFUSED）：${message}`
  if (code === 'ECONNRESET') return `连接被重置（ECONNRESET）：${message}`
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timeout/i.test(message)) return `连接超时：${message}`
  if (/CERT|SSL|TLS|self-signed/i.test(String(code) + message)) return `TLS/证书问题（${code || 'TLS'}）：${message}`
  return code ? `${code}：${message}` : message
}

/** 解析线路上的 proxy：只认 http/https 代理（Clash/v2rayN 的 HTTP 混合端口），socks 给明确提示。 */
function parseProxy(proxy) {
  let via
  try {
    via = new URL(String(proxy))
  } catch {
    throw new Error(`代理地址不合法：${proxy}（应形如 http://127.0.0.1:7890）`)
  }
  if (via.protocol !== 'http:' && via.protocol !== 'https:') {
    throw new Error(`代理只支持 http/https（Clash/v2rayN 用它们的 HTTP 混合端口，socks5:// 不支持）：${proxy}`)
  }
  const auth = via.username
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(via.username)}:${decodeURIComponent(via.password)}`).toString('base64')
    : ''
  return {
    protocol: via.protocol,
    hostname: via.hostname,
    port: Number(via.port) || (via.protocol === 'https:' ? 443 : 80),
    auth,
  }
}

/** 让代理对目标开 CONNECT 隧道，并在隧道上完成 TLS，返回加密好的 socket。 */
function openTunnel(via, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const send = via.protocol === 'https:' ? httpsRequest : httpRequest
    const req = send({
      hostname: via.hostname,
      port: via.port,
      method: 'CONNECT',
      path: `${host}:${port}`,
      agent: false,
      headers: via.auth ? { 'proxy-authorization': via.auth } : {},
      timeout: timeoutMs,
    })
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`代理拒绝 CONNECT（HTTP ${res.statusCode}）：${via.hostname}:${via.port}`))
        return
      }
      if (head && head.length) socket.unshift(head)
      // TLS 由我们自己在隧道上做：servername 用目标域名，证书按目标校验
      const tlsSocket = tlsConnect({ socket, servername: host })
      tlsSocket.once('error', error => {
        tlsSocket.destroy()
        reject(error)
      })
      tlsSocket.once('secureConnect', () => resolve(tlsSocket))
    })
    req.on('timeout', () => req.destroy(new Error(`代理连接超时（${via.hostname}:${via.port}）`)))
    req.on('error', error => reject(error))
    req.end()
  })
}

/**
 * 发一个请求，把响应整体读成 Buffer。
 * options.proxy 填了（如 http://127.0.0.1:7890）就走该 HTTP/HTTPS 代理：
 * https 目标先 CONNECT 隧道再在其上做 TLS，http 目标按绝对 URL 转给代理；不填＝直连。
 * @returns {Promise<{status:number, statusText:string, headers:Record<string,string>, buffer:Buffer}>}
 */
export async function requestBuffer(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 600000,
    signal,
    maxRedirects = 5,
    proxy,
  } = options

  let target
  try {
    target = new URL(url)
  } catch {
    throw new Error(`URL 不合法：${url}`)
  }
  const isHttps = target.protocol === 'https:'
  const via = proxy ? parseProxy(proxy) : null

  // https + 代理：先让代理开隧道并在其上完成 TLS，再交给你一个「已经加密」的 socket。
  // 注意：请求级 createConnection 会被 agent 忽略（agent 用自己的 createConnection），
  // 所以照 tunnel-agent 的老办法——建一个专用 agent，把实例属性 createConnection 指到隧道 socket。
  let tunnel = null
  if (via && isHttps) tunnel = await openTunnel(via, target.hostname, Number(target.port) || 443, timeoutMs)

  return new Promise((resolve, reject) => {
    const send = isHttps ? httpsRequest : httpRequest
    const payload = body === undefined || body === null
      ? undefined
      : Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    const finalHeaders = { ...headers }
    if (payload) finalHeaders['content-length'] = String(payload.length)
    if (via) {
      if (via.auth) finalHeaders['proxy-authorization'] = via.auth
      // http 转发：请求行是绝对 URL，Host 要指向目标而不是代理
      if (!isHttps) finalHeaders.host = target.host
    }
    let agent = false
    if (via && isHttps) {
      agent = new HttpsAgent({ keepAlive: false })
      agent.createConnection = () => tunnel
    }
    const req = send(via && !isHttps
      ? { hostname: via.hostname, port: via.port, path: url, method, headers: finalHeaders, agent: false }
      : {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers: finalHeaders,
          // agent:false = 每条请求新建连接，既不复用连接池，也不会被系统代理 agent 接管
          agent,
        })

    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      fn(value)
    }

    const timer = setTimeout(() => {
      req.destroy(new Error(`请求超过 ${timeoutMs}ms 没结果`))
    }, timeoutMs)

    const onAbort = signal ? () => req.destroy(new Error('已取消')) : undefined
    if (signal) {
      if (signal.aborted) {
        finish(reject, new Error('已取消'))
        return
      }
      signal.addEventListener('abort', onAbort)
    }

    req.on('response', response => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if (status >= 300 && status < 400 && location && maxRedirects > 0) {
        response.resume()
        let next
        try {
          next = new URL(location, url).toString()
        } catch {
          finish(reject, new Error(`重定向地址不合法：${location}`))
          return
        }
        const nextHeaders = { ...headers }
        delete nextHeaders['content-length']
        // 301/302/303 一律降级成 GET，别把表单再发一遍
        requestBuffer(next, {
          method: 'GET',
          headers: nextHeaders,
          timeoutMs,
          signal,
          maxRedirects: maxRedirects - 1,
          proxy,
        }).then(value => finish(resolve, value), error => finish(reject, error))
        return
      }

      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => finish(resolve, {
        status,
        statusText: response.statusMessage ?? '',
        headers: response.headers,
        buffer: Buffer.concat(chunks),
      }))
      response.on('error', error => finish(reject, error))
    })

    req.on('error', error => finish(reject, error))

    if (payload) req.write(payload)
    req.end()
  })
}

/** 拼 multipart/form-data（不依赖全局 FormData，行为可预期）。 */
export function buildMultipart(fields, files) {
  const boundary = `----dshImageStudio${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`
  const chunks = []
  for (const [name, value] of Object.entries(fields ?? {})) {
    if (value === undefined || value === null) continue
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      'utf8',
    ))
  }
  for (const file of files ?? []) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
      `Content-Type: ${file.type}\r\n\r\n`,
      'utf8',
    ))
    chunks.push(file.buffer)
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}
