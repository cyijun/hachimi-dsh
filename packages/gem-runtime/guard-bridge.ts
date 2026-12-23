import { createServer } from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { assertLiteralIpv4 } from './guard-manifest.ts'
import type { ProbeAuth } from './guard-manifest.ts'

export interface ConnectTarget {
  host: string
  port: number
}

export interface Socks5ConnectOptions {
  host: string
  port: number
  username: string
  password: string
  destHost: string
  destPort: number
  timeoutMs?: number
  onSocket?: (socket: net.Socket) => void
}

export interface SocksBridgeEgress {
  direct?: false
  host?: string
  port?: number | string
  username?: string
  password?: string
  probeAuth?: ProbeAuth | null
}

export interface DirectBridgeEgress {
  direct: true
  allow?: readonly string[]
}

export interface BridgeEgressInput {
  direct?: boolean
  transport?: 'socks5' | 'http-connect'
  allow?: readonly string[]
  host?: string
  port?: number | string
  username?: string
  password?: string
  probeAuth?: ProbeAuth | null
}

export interface BridgeManifest {
  egress: BridgeEgressInput
}

export interface StartBridgeOptions {
  allow?: () => boolean
  onDeny?: (target: string) => void
}

export interface BridgeHandle {
  host: string
  port: number
  upstreamHost: string | null
  upstreamPort: number | null
  direct?: boolean
  block(): void
  dropAll(): void
  close(): Promise<void>
}

export type GuardBridge = BridgeHandle

function parseConnectTarget(url: string | undefined): ConnectTarget | null {
  if (typeof url !== 'string' || !url.includes(':')) {
    return null
  }
  const colon = url.lastIndexOf(':')
  const host = url.slice(0, colon)
  const port = Number(url.slice(colon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null
  }
  return { host, port }
}

function socks5Connect(options: Socks5ConnectOptions): Promise<net.Socket> {
  const socket = net.connect({ host: options.host, port: options.port, family: 4 })
  if (options.onSocket) {
    options.onSocket(socket)
  }
  return new Promise<net.Socket>((resolve, reject) => {
    // The stage a timeout stopped at says where it hangs: tcp (the egress itself), greet or auth (the
    // egress's SOCKS5 server), reply (the egress connecting on to the destination).
    const timer = setTimeout(() => {
      fail(new Error('socks timeout at ' + stage))
    }, options.timeoutMs || 15000)
    let stage: 'tcp' | 'greet' | 'auth' | 'reply' = 'tcp'
    let buf: Buffer = Buffer.alloc(0)
    let settled = false

    function fail(error: unknown): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners('data')
      socket.on('error', () => {})
      socket.destroy()
      reject(error)
    }

    function onEarlyClose(): void {
      fail(new Error('socks closed'))
    }
    socket.on('error', error => {
      fail(error)
    })
    socket.on('close', onEarlyClose)
    socket.on('connect', () => {
      if (settled) {
        return
      }
      stage = 'greet'
      socket.write(Buffer.from([0x05, 0x01, 0x02]))
    })
    socket.on('data', chunk => {
      if (settled) {
        return
      }
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      try {
        if (stage === 'greet') {
          if (buf.length < 2) {
            return
          }
          if (buf[0] !== 0x05 || buf[1] !== 0x02) {
            throw new Error('socks method rejected')
          }
          buf = buf.subarray(2)
          stage = 'auth'
          const user = Buffer.from(options.username)
          const pass = Buffer.from(options.password)
          if (user.length > 255 || pass.length > 255) {
            throw new Error('socks auth length')
          }
          socket.write(Buffer.concat([
            Buffer.from([0x01, user.length]),
            user,
            Buffer.from([pass.length]),
            pass,
          ]))
        }
        if (stage === 'auth') {
          if (buf.length < 2) {
            return
          }
          if (buf[0] !== 0x01 || buf[1] !== 0x00) {
            throw new Error('socks auth rejected')
          }
          buf = buf.subarray(2)
          stage = 'reply'
          const host = Buffer.from(options.destHost)
          if (host.length < 1 || host.length > 255) {
            throw new Error('dest host')
          }
          const req = Buffer.alloc(7 + host.length)
          req[0] = 0x05
          req[1] = 0x01
          req[2] = 0x00
          req[3] = 0x03
          req[4] = host.length
          host.copy(req, 5)
          req.writeUInt16BE(options.destPort, 5 + host.length)
          socket.write(req)
        }
        if (stage === 'reply') {
          if (buf.length < 5) {
            return
          }
          if (buf[0] !== 0x05 || buf[1] !== 0x00) {
            throw new Error(`socks connect rejected ${buf[1]}`)
          }
          const atyp = buf[3]
          let need = 0
          if (atyp === 0x01) {
            need = 10
          } else if (atyp === 0x04) {
            need = 22
          } else if (atyp === 0x03) {
            need = 7 + buf[4]
          } else {
            throw new Error('socks atyp')
          }
          if (buf.length < need) {
            return
          }
          const rest = buf.subarray(need)
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          socket.removeAllListeners('data')
          socket.removeListener('close', onEarlyClose)
          if (rest.length) {
            socket.unshift(rest)
          }
          resolve(socket)
        }
      } catch (error) {
        fail(error)
      }
    })
  })
}

function httpConnect(options: {
  host: string
  port: number
  destHost: string
  destPort: number
  timeoutMs?: number
  onSocket?: (socket: net.Socket) => void
}): Promise<net.Socket> {
  const socket = net.connect({ host: options.host, port: options.port, family: 4 })
  if (options.onSocket) {
    options.onSocket(socket)
  }
  return new Promise<net.Socket>((resolve, reject) => {
    const timer = setTimeout(() => {
      fail(new Error('http-connect timeout'))
    }, options.timeoutMs || 15000)
    let buf: Buffer = Buffer.alloc(0)
    let settled = false

    function fail(error: unknown): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners('data')
      socket.on('error', () => {})
      socket.destroy()
      reject(error)
    }

    function onEarlyClose(): void {
      fail(new Error('http-connect closed'))
    }

    socket.on('error', fail)
    socket.on('close', onEarlyClose)
    socket.on('connect', () => {
      if (settled) return
      const target = `${options.destHost}:${options.destPort}`
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
    })
    socket.on('data', chunk => {
      if (settled) return
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      const marker = buf.indexOf('\r\n\r\n')
      if (marker < 0) {
        if (buf.length > 8192) fail(new Error('http-connect header too large'))
        return
      }
      const line = buf.subarray(0, marker).toString('ascii').split('\r\n')[0] || ''
      if (!/^HTTP\/1\.[01] 200(?: |$)/.test(line)) {
        fail(new Error(`http-connect rejected: ${line.slice(0, 80)}`))
        return
      }
      const rest = buf.subarray(marker + 4)
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners('data')
      socket.removeListener('close', onEarlyClose)
      if (rest.length) {
        socket.unshift(rest)
      }
      resolve(socket)
    })
  })
}

function trackSocket(tracked: Set<Duplex>, socket: Duplex): void {
  tracked.add(socket)
  socket.on('error', () => {})
  socket.once('close', () => {
    tracked.delete(socket)
  })
}

/**
 * HTTP CONNECT bridge to one literal SOCKS upstream.
 * allow() is the caller's gate. This object does not call the guard.
 * block() is permanent; a later healthy egress needs a new bridge.
 */
export function startBridge(
  manifest: BridgeManifest,
  options: StartBridgeOptions = {},
): Promise<BridgeHandle> {
  const egress = manifest.egress
  if (egress && egress.direct) {
    return startDirectBridge(egress as DirectBridgeEgress, options)
  }
  assertLiteralIpv4(egress.host, 'egress.host')
  const upstreamHost = egress.host
  const upstreamPort = Number(egress.port)
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error('upstream port 无效')
  }
  const allow = options.allow || (() => true)
  const tracked = new Set<Duplex>()
  let blocked = false
  const server = createServer((_req, res) => {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('CONNECT only')
  })
  server.on('connection', socket => {
    trackSocket(tracked, socket)
    if (blocked) {
      socket.destroy()
    }
  })
  server.on('connect', (req, client, head) => {
    if (blocked || !allow()) {
      if (!client.destroyed) {
        client.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      }
      return
    }
    const target = parseConnectTarget(req.url)
    if (!target) {
      if (!client.destroyed) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      }
      return
    }
    let auth: { username?: string; password?: string } = egress
    if (target.host === 'api.ipify.org' && target.port === 443 && egress.probeAuth) {
      auth = egress.probeAuth
    }
    const pending =
      egress.transport === 'http-connect'
        ? httpConnect({
            host: upstreamHost,
            port: upstreamPort,
            destHost: target.host,
            destPort: target.port,
            onSocket(upstream) {
              trackSocket(tracked, upstream)
            },
          })
        : socks5Connect({
            host: upstreamHost,
            port: upstreamPort,
            username: auth.username ?? '',
            password: auth.password ?? '',
            destHost: target.host,
            destPort: target.port,
            onSocket(upstream) {
              trackSocket(tracked, upstream)
            },
          })
    pending.then(remote => {
      if (blocked || client.destroyed || remote.destroyed) {
        client.destroy()
        remote.destroy()
        return
      }
      const drop = (): void => {
        if (!client.destroyed) {
          client.destroy()
        }
        if (!remote.destroyed) {
          remote.destroy()
        }
      }
      client.on('close', drop)
      remote.on('close', drop)
      client.on('error', drop)
      remote.on('error', drop)
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) {
        remote.write(head)
      }
      remote.pipe(client)
      client.pipe(remote)
    }).catch((err: unknown) => {
      if (!client.destroyed) {
        const message = err instanceof Error ? err.message : String(err || 'socks error')
        const why = String(message || 'socks error').replace(/[\r\n]+/g, ' ').slice(0, 160)
        client.end(`HTTP/1.1 502 Bad Gateway\r\nX-Bridge-Error: ${why}\r\n\r\n`)
      }
    })
  })
  function dropAll(): void {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections()
    }
    for (const sock of Array.from(tracked)) {
      if (!sock.destroyed) {
        sock.destroy()
      }
    }
  }
  function block(): void {
    blocked = true
    dropAll()
  }
  return new Promise<BridgeHandle>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const boundPort = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        host: '127.0.0.1',
        port: boundPort,
        upstreamHost,
        upstreamPort,
        block,
        dropAll,
        close(): Promise<void> {
          block()
          return new Promise<void>(done => {
            server.close(() => {
              done()
            })
          })
        },
      })
    })
  })
}

/**
 * Allow-list bridge without an exit (Hachimi's Qwen author, user 2026-11-12: "沙箱禁止给 claude code 官方地址发送任何消息，只允许和
 * qwen 这个地址有交流 … 不需要配置特殊的出网出口"). The sandboxed CLI can still reach only this loopback port; this bridge opens a
 * direct TCP connection for a CONNECT whose host:port is exactly one of egress.allow ("host:443"), and answers 403 to every other
 * target (api.anthropic.com, statsig, sentry, …). No SOCKS upstream, no exit IP.
 */
function startDirectBridge(
  egress: DirectBridgeEgress,
  options: StartBridgeOptions = {},
): Promise<BridgeHandle> {
  const allowList = new Set((egress.allow || []).map(item => String(item).toLowerCase()))
  if (!allowList.size) {
    throw new Error('direct bridge 需要 allow 列表')
  }
  const allow = options.allow || (() => true)
  const onDeny = options.onDeny || (() => {})
  const tracked = new Set<Duplex>()
  let blocked = false
  const server = createServer((_req, res) => {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('CONNECT only')
  })
  server.on('connection', socket => {
    trackSocket(tracked, socket)
    if (blocked) {
      socket.destroy()
    }
  })
  server.on('connect', (req, client, head) => {
    if (blocked || !allow()) {
      if (!client.destroyed) {
        client.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      }
      return
    }
    const target = parseConnectTarget(req.url)
    if (!target || !allowList.has(`${target.host.toLowerCase()}:${target.port}`)) {
      try { onDeny(String(req.url).slice(0, 200)) } catch {}
      if (!client.destroyed) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      }
      return
    }
    const remote = net.connect({ host: target.host, port: target.port })
    trackSocket(tracked, remote)
    const timer = setTimeout(() => remote.destroy(new Error('connect timeout')), 15000)
    let connected = false
    const drop = (): void => {
      clearTimeout(timer)
      if (!client.destroyed) {
        client.destroy()
      }
      if (!remote.destroyed) {
        remote.destroy()
      }
    }
    remote.once('connect', () => {
      clearTimeout(timer)
      connected = true
      if (blocked || client.destroyed) {
        drop()
        return
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) {
        remote.write(head)
      }
      remote.pipe(client)
      client.pipe(remote)
    })
    remote.on('error', () => {
      if (!client.destroyed && !connected) {
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      }
      drop()
    })
    client.on('close', drop)
    remote.on('close', drop)
    client.on('error', drop)
  })
  function dropAll(): void {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections()
    }
    for (const sock of Array.from(tracked)) {
      if (!sock.destroyed) {
        sock.destroy()
      }
    }
  }
  function block(): void {
    blocked = true
    dropAll()
  }
  return new Promise<BridgeHandle>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const boundPort = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        host: '127.0.0.1',
        port: boundPort,
        upstreamHost: null,
        upstreamPort: null,
        direct: true,
        block,
        dropAll,
        close(): Promise<void> {
          block()
          return new Promise<void>(done => {
            server.close(() => {
              done()
            })
          })
        },
      })
    })
  })
}

export { socks5Connect }
