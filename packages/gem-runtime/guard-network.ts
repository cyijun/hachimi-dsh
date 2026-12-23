import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import type { ChildProcess } from 'node:child_process'

export interface ProbeIpifyTarget {
  host?: string
  port?: number
  servername?: string
  path?: string
  rejectUnauthorized?: boolean
}

export interface AttachedProcess {
  pid?: number
  exitCode?: number | null
  kill?: (signal?: NodeJS.Signals | number) => boolean
  on?: (event: 'exit', listener: () => void) => unknown
}

export interface CreateGuardOptions {
  proxyPort: number
  expectedIp: string
  probe?: ((port: number) => Promise<string>) | unknown
  intervalMs?: number
  onFailure?: () => void
  probeAttempts?: number
  probeRetryMs?: number
  onProbeError?: (error: unknown, attempt: number, final: boolean) => void
}

export interface NetworkGuard {
  check(): Promise<string>
  allow(): boolean
  assertHealthy(): void
  attach(proc: ChildProcess | AttachedProcess): void
  startWatch(): void
  stop(): void
}

/**
 * Port-only sandbox rule. This is accepted macOS syntax.
 * It does not pin a remote IP; the bridge and manifest do that.
 */
export function sandboxProfile(
  port: number,
  extraPorts: readonly number[] = [],
  unixSockets: readonly string[] = [],
): string {
  for (const value of [port, ...extraPorts]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error('sandbox port 无效')
    }
  }
  for (const path of unixSockets) {
    if (typeof path !== 'string' || !path.startsWith('/') || /["\\\n]/.test(path)) {
      throw new Error('sandbox unix socket 路径无效')
    }
  }
  // extraPorts: loopback-only services of this app (the model relay). unixSockets: exact
  // socket files of local agents (orangeHand's ~/.orangehand/sock). Nothing else is reachable.
  return [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound)',
    `(allow network-outbound (remote tcp "localhost:${port}"))`,
    ...extraPorts.map(extra => `(allow network-outbound (remote tcp "localhost:${extra}"))`),
    ...unixSockets.map(path => `(allow network-outbound (remote unix-socket (path-literal "${path}")))`),
    '',
  ].join('\n')
}

function isIpv4(text: string): boolean {
  const parts = text.split('.')
  if (parts.length !== 4) {
    return false
  }
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return false
    }
    if (part.length > 1 && part.startsWith('0')) {
      return false
    }
    if (Number(part) > 255) {
      return false
    }
  }
  return true
}

/**
 * One deadline covers CONNECT, TLS, and the HTTP body.
 * `target` overrides the origin for tests. Production calls omit it.
 */
export function probeIpify(
  proxyPort: number,
  timeoutMs = 20000,
  target: ProbeIpifyTarget = {},
): Promise<string> {
  const host = typeof target.host === 'string' ? target.host : 'api.ipify.org'
  const port = typeof target.port === 'number' && Number.isInteger(target.port) ? target.port : 443
  const servername = typeof target.servername === 'string' ? target.servername : host
  const path = typeof target.path === 'string' ? target.path : '/?format=text'
  const rejectUnauthorized = target.rejectUnauthorized !== false
  const maxBody = 64
  return new Promise<string>((resolve, reject) => {
    let settled = false
    let tlsSock: tls.TLSSocket | null = null
    let request: http.ClientRequest | null = null
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort })
    const timer = setTimeout(() => {
      finish(new Error('probe timeout'))
    }, timeoutMs)
    let buf: Buffer = Buffer.alloc(0)
    let phase: 'connect' | 'tls' | 'http' = 'connect'

    function finish(error: Error | null, value?: string): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (request) {
        request.destroy()
      }
      if (tlsSock) {
        tlsSock.removeAllListeners('error')
        tlsSock.removeAllListeners('data')
        tlsSock.on('error', () => {})
        tlsSock.destroy()
      }
      socket.removeAllListeners('error')
      socket.removeAllListeners('data')
      socket.on('error', () => {})
      socket.destroy()
      if (error) {
        reject(error)
        return
      }
      resolve(value ?? '')
    }

    socket.on('error', error => {
      finish(error)
    })
    socket.on('close', () => {
      if (!settled && phase === 'connect') {
        finish(new Error('probe socket closed'))
      }
    })
    socket.on('connect', () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)
    })
    socket.on('data', chunk => {
      if (phase !== 'connect') {
        return
      }
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      if (buf.length > 8192) {
        finish(new Error('proxy response too large'))
        return
      }
      const marker = buf.indexOf('\r\n\r\n')
      if (marker < 0) {
        return
      }
      const head = buf.subarray(0, marker).toString('utf8')
      const rest = buf.subarray(marker + 4)
      if (!head.startsWith('HTTP/1.1 200') && !head.startsWith('HTTP/1.0 200')) {
        finish(new Error('日本出口节点暂时连不上，这条消息没有发出去，请重新发送'))
        return
      }
      phase = 'tls'
      socket.removeAllListeners('data')
      if (rest.length) {
        socket.unshift(rest)
      }
      const secured = tls.connect({
        socket,
        servername,
        rejectUnauthorized,
      })
      tlsSock = secured
      secured.on('error', error => {
        finish(error)
      })
      secured.once('secureConnect', () => {
        if (settled) {
          return
        }
        phase = 'http'
        // Node's HTTP parser waits for Content-Length, chunk termination or EOF.
        // A valid-looking IPv4 prefix in a TLS chunk is not a complete response.
        request = http.request({
          host,
          port,
          path,
          method: 'GET',
          maxHeaderSize: 8192,
          createConnection: () => secured,
          headers: { Host: servername, Connection: 'close', Accept: 'text/plain' },
        }, response => {
          if (response.statusCode !== 200) {
            finish(new Error('ipify status rejected'))
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (dataChunk: Buffer) => {
            size += dataChunk.length
            if (size > maxBody) {
              finish(new Error('ipify body too large'))
              return
            }
            chunks.push(dataChunk)
          })
          response.on('error', error => finish(error))
          response.on('aborted', () => finish(new Error('ipify response incomplete')))
          response.on('end', () => {
            if (!response.complete) {
              finish(new Error('ipify response incomplete'))
              return
            }
            const text = Buffer.concat(chunks).toString('utf8').trim()
            if (!isIpv4(text)) {
              finish(new Error('ipify body is not ipv4'))
              return
            }
            finish(null, text)
          })
        })
        request.on('error', error => finish(error))
        request.end()
      })
    })
  })
}

/**
 * Health check of a direct allow-list bridge (guard-bridge.mjs startDirectBridge): CONNECT host:port through it and finish a
 * TLS handshake with the certificate checked. Resolves `expect` (the guard compares it like an exit IP), so createGuard works
 * unchanged for an author without an exit.
 */
export function probeTlsReach(
  proxyPort: number,
  host: string,
  expect: string,
  port = 443,
  timeoutMs = 15000,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false
    let tlsSock: tls.TLSSocket | null = null
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort })
    const timer = setTimeout(() => finish(new Error('direct probe timeout')), timeoutMs)
    let buf: Buffer = Buffer.alloc(0)
    function finish(error: Error | null): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      for (const s of [tlsSock, socket]) {
        if (s) {
          s.removeAllListeners('error')
          s.on('error', () => {})
          s.destroy()
        }
      }
      if (error) {
        reject(error)
      } else {
        resolve(expect)
      }
    }
    socket.on('error', error => finish(error))
    socket.on('connect', () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)
    })
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      const marker = buf.indexOf('\r\n\r\n')
      if (marker < 0) {
        if (buf.length > 8192) {
          finish(new Error('proxy response too large'))
        }
        return
      }
      const head = buf.subarray(0, marker).toString('utf8')
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        finish(new Error('千问接口连不上（' + head.split('\r\n')[0].slice(0, 60) + '）'))
        return
      }
      socket.removeAllListeners('data')
      tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized: true })
      tlsSock.on('error', error => finish(error))
      tlsSock.once('secureConnect', () => finish(null))
    })
  })
}

function killAttached(child: AttachedProcess | null | undefined): void {
  if (!child) {
    return
  }
  if (child.exitCode != null) {
    return
  }
  const pid = child.pid
  let groupKilled = false
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0 && pid !== process.pid) {
    try {
      process.kill(-pid, 'SIGKILL')
      groupKilled = true
    } catch {
      groupKilled = false
    }
  }
  if (!groupKilled && typeof child.kill === 'function') {
    try {
      child.kill('SIGKILL')
    } catch {
      // The child can already be gone.
    }
  }
}

export function createGuard(options: CreateGuardOptions): NetworkGuard {
  const proxyPort = options.proxyPort
  const expectedIp = options.expectedIp
  const probe: (port: number) => Promise<string> = typeof options.probe === 'function'
    ? (options.probe as (port: number) => Promise<string>)
    : ((port: number) => probeIpify(port))
  const intervalMs = options.intervalMs || 30000
  const onFailure = options.onFailure || (() => {})
  const probeAttempts = options.probeAttempts || 3
  const probeRetryMs = options.probeRetryMs ?? 2000
  const onProbeError = options.onProbeError || (() => {})
  const children = new Set<AttachedProcess>()
  let healthy = false
  let stopped = false
  let generation = 0
  let inflight: Promise<string> | null = null
  let timer: NodeJS.Timeout | null = null

  function killAll(): void {
    for (const child of children) {
      killAttached(child)
    }
  }

  function failClosed(): void {
    healthy = false
    generation += 1
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    killAll()
    try {
      onFailure()
    } catch {
      // The runner closes the bridge; a throw there must not revive the guard.
    }
  }

  function check(): Promise<string> {
    if (stopped) {
      return Promise.reject(new Error('egress guard closed'))
    }
    if (inflight) {
      return inflight
    }
    const ticket = generation
    const run = (async (): Promise<string> => {
      let ip = ''
      // A probe that fails to get through (the JP node blips: timeout, CONNECT rejected) is retried
      // before failing closed: one blip used to SIGKILL a CLI that sat waiting for the user's answer
      // (AskUserQuestion → "No answer provided", 2026-10-13). A wrong exit IP still fails closed at once
      // (below); while the egress is down the sandboxed CLI cannot reach anything anyway.
      for (let attempt = 1; ; attempt++) {
        try {
          ip = await probe(proxyPort)
          break
        } catch (error) {
          const final = attempt >= probeAttempts
          try { onProbeError(error, attempt, final) } catch {}
          if (stopped || ticket !== generation) {
            throw error
          }
          if (final) {
            failClosed()
            throw error
          }
          await new Promise<void>(resolve => setTimeout(resolve, probeRetryMs))
        }
      }
      if (stopped || ticket !== generation) {
        throw new Error('egress guard closed')
      }
      if (ip !== expectedIp) {
        failClosed()
        throw new Error('egress ip mismatch')
      }
      if (stopped || ticket !== generation) {
        throw new Error('egress guard closed')
      }
      healthy = true
      return ip
    })()
    inflight = run
    run.then(() => {
      if (inflight === run) {
        inflight = null
      }
    }, () => {
      if (inflight === run) {
        inflight = null
      }
    })
    return run
  }

  return {
    check,
    allow(): boolean {
      if (stopped) {
        return false
      }
      return healthy
    },
    assertHealthy(): void {
      if (!healthy || stopped) {
        throw new Error('egress guard closed')
      }
    },
    attach(proc: ChildProcess | AttachedProcess): void {
      children.add(proc)
      if (proc && typeof proc.on === 'function') {
        proc.on('exit', () => {
          children.delete(proc)
        })
      }
    },
    startWatch(): void {
      if (stopped) {
        return
      }
      if (timer) {
        clearInterval(timer)
      }
      timer = setInterval(() => {
        check().catch(() => {})
      }, intervalMs)
      if (timer.unref) {
        timer.unref()
      }
    },
    stop(): void {
      stopped = true
      healthy = false
      generation += 1
      if (timer) {
        clearInterval(timer)
      }
      timer = null
      killAll()
      children.clear()
    },
  }
}
