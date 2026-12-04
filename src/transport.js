/**
 * 直连 HTTP 传输层。
 *
 * 为什么不用全局 fetch：DSH 跑在 Electron 里，主进程的 fetch 走 Chromium 网络栈，
 * 会吃系统/环境代理（这台机器上 HTTP_PROXY=127.0.0.1:10809，代理规则对部分中转站不生效，
 * 于是 `fetch failed`，但直连明明是 200）。这里用 node:http(s) 自己发请求并 `agent: false`，
 * 等于恒定直连，中转站可不可达只取决于网络本身。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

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

/**
 * 发一个请求，把响应整体读成 Buffer。
 * @returns {Promise<{status:number, statusText:string, headers:Record<string,string>, buffer:Buffer}>}
 */
export function requestBuffer(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 600000,
    signal,
    maxRedirects = 5,
  } = options

  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
    } catch (error) {
      reject(new Error(`URL 不合法：${url}`))
      return
    }

    const isHttps = target.protocol === 'https:'
    const send = isHttps ? httpsRequest : httpRequest
    const payload = body === undefined || body === null
      ? undefined
      : Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    const finalHeaders = { ...headers }
    if (payload) finalHeaders['content-length'] = String(payload.length)

    const req = send({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers: finalHeaders,
      // agent:false = 每条请求新建连接，既不复用连接池，也不会被代理 agent 接管
      agent: false,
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
