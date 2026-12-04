import express from 'express'
import request from 'supertest'
import type { OrdnanceSurveyAuthOptions } from './index'

jest.mock('@map/scripts/core/config', () => ({
  __esModule: true,
  default: {
    tiles: {
      srs: '3857',
      urls: {
        localBasePath: '/os-map/vector',
        vectorSourceUrl: 'https://api.os.uk/maps/vector/v1/vts',
        authUrl: 'https://api.os.uk/oauth2/token/v1',
      },
      cacheExpirySeconds: 604800,
    },
  },
}))

const SECRET = 'super-secret-value'
const VTS = 'https://api.os.uk/maps/vector/v1/vts'
const STYLE_URL = `${VTS}/resources/styles?srs=3857`
const SOURCE_URL = `${VTS}?srs=3857`

const mockFetch = jest.fn()
global.fetch = mockFetch as unknown as typeof fetch

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Error',
  headers: { get: () => 'application/json' },
  json: async () => body,
  text: async () => JSON.stringify(body),
})

const tokenResponse = () => jsonResponse({ access_token: 'os-token', token_type: 'Bearer', expires_in: 3600 })

const styleBody = () => ({
  sprite: `${VTS}/resources/sprites/sprite`,
  sources: { esri: { type: 'vector', url: SOURCE_URL } },
})

const sourceBody = () => ({ tiles: [`${VTS}/tile/{z}/{y}/{x}.pbf`] })

const tileResponse = () => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/x-protobuf' },
  arrayBuffer: async () => Buffer.from('tile-bytes'),
})

const timeoutError = () =>
  Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })

function routeFetch(handlers: Record<string, () => unknown>) {
  mockFetch.mockImplementation(async (url: string) => {
    const key = Object.keys(handlers).find(k => url.startsWith(k))
    if (!key) throw new Error(`Unexpected fetch: ${url}`)
    return handlers[key]()
  })
}

const authUrl = 'https://api.os.uk/oauth2/token/v1'

async function buildApp(extra: Partial<OrdnanceSurveyAuthOptions> = {}) {
  // Import fresh each time, because the token is cached in the module and would carry over between tests
  const { emOrdnanceSurveyAuth } = await import('./index')
  const logger = { info: jest.fn(), error: jest.fn() }
  const next = jest.fn()
  const app = express()
  app.use(emOrdnanceSurveyAuth({ apiKey: 'key', apiSecret: SECRET, logger, ...extra }))
  app.use((err: Error, _req: express.Request, _res: express.Response, nextFn: express.NextFunction) => {
    next(err)
    nextFn(err)
  })
  return { app, logger, next }
}

function allLoggedText(logger: { info: jest.Mock; error: jest.Mock }) {
  return JSON.stringify([...logger.info.mock.calls, ...logger.error.mock.calls])
}

describe('emOrdnanceSurveyAuth requests to Ordnance Survey', () => {
  beforeEach(() => {
    jest.resetModules()
    mockFetch.mockReset()
  })

  describe('successful requests', () => {
    it('serves style, source and tile with rewritten URLs', async () => {
      routeFetch({
        [authUrl]: tokenResponse,
        [STYLE_URL]: () => jsonResponse(styleBody()),
        [SOURCE_URL]: () => jsonResponse(sourceBody()),
        [`${VTS}/tile/`]: tileResponse,
      })
      const { app } = await buildApp()

      const style = await request(app).get('/os-map/vector/style').expect(200)
      expect(style.body.sources.esri.url).toBe('/os-map/vector/source')
      expect(style.body.sprite).toBe('/os-map/vector/assets/sprites/sprite')

      const source = await request(app).get('/os-map/vector/source').expect(200)
      expect(source.body.tiles).toEqual(['/os-map/vector/tiles/{z}/{y}/{x}.pbf'])

      const tile = await request(app)
        .get('/os-map/vector/tiles/1/2/3.pbf')
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('end', () => cb(null, Buffer.concat(chunks)))
        })
        .expect(200)
      expect(tile.body.toString()).toBe('tile-bytes')
    })

    it('applies a timeout signal to every Ordnance Survey fetch, including the token request', async () => {
      routeFetch({
        [authUrl]: tokenResponse,
        [STYLE_URL]: () => jsonResponse(styleBody()),
        [SOURCE_URL]: () => jsonResponse(sourceBody()),
        [`${VTS}/tile/`]: tileResponse,
      })
      const { app } = await buildApp({ timeoutMs: 1234 })

      await request(app).get('/os-map/vector/source').expect(200)
      await request(app).get('/os-map/vector/tiles/1/2/3.pbf').expect(200)

      expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(4)
      mockFetch.mock.calls.forEach(([, init]) => {
        expect(init.signal).toBeInstanceOf(AbortSignal)
      })
    })
  })

  describe('timeouts', () => {
    it.each([
      ['style', '/os-map/vector/style'],
      ['source', '/os-map/vector/source'],
      ['tile', '/os-map/vector/tiles/1/2/3.pbf'],
    ])('returns 504 JSON when the %s request times out', async (_name, path) => {
      routeFetch({
        [authUrl]: tokenResponse,
        [VTS]: () => {
          throw timeoutError()
        },
      })
      const { app, next } = await buildApp()

      const res = await request(app).get(path).expect(504)

      expect(res.headers['content-type']).toMatch(/application\/json/)
      expect(res.body).toEqual({ error: 'Map data request timed out' })
      expect(next).not.toHaveBeenCalled()
    })

    it('returns 504 JSON when the token request times out', async () => {
      routeFetch({
        [authUrl]: () => {
          throw timeoutError()
        },
      })
      const { app, next } = await buildApp()

      const res = await request(app).get('/os-map/vector/tiles/1/2/3.pbf').expect(504)

      expect(res.body).toEqual({ error: 'Map data request timed out' })
      expect(next).not.toHaveBeenCalled()
    })
  })

  describe('Ordnance Survey failures', () => {
    it('returns 502 JSON for network errors', async () => {
      routeFetch({
        [authUrl]: tokenResponse,
        [VTS]: () => {
          throw new Error('Network failure')
        },
      })
      const { app } = await buildApp()

      const res = await request(app).get('/os-map/vector/style').expect(502)

      expect(res.body).toEqual({ error: 'Map data is currently unavailable' })
      expect(res.text).not.toContain('Network failure')
    })

    it('/source does not forward the Ordnance Survey status or body', async () => {
      routeFetch({
        [authUrl]: tokenResponse,
        [STYLE_URL]: () => jsonResponse({ detail: 'forbidden-body' }, 403),
      })
      const { app } = await buildApp()

      const res = await request(app).get('/os-map/vector/source').expect(502)

      expect(res.body).toEqual({ error: 'Map data is currently unavailable' })
      expect(res.text).not.toContain('forbidden-body')

      routeFetch({
        [authUrl]: tokenResponse,
        [STYLE_URL]: () => jsonResponse(styleBody()),
        [SOURCE_URL]: () => jsonResponse({ detail: 'source-body' }, 404),
      })
      const second = await request(app).get('/os-map/vector/source').expect(502)
      expect(second.text).not.toContain('source-body')
    })
  })

  describe('token handling', () => {
    it('returns 502 for a failed token request and retries the token on the next request', async () => {
      let tokenCalls = 0
      routeFetch({
        [authUrl]: () => {
          tokenCalls += 1
          return tokenCalls === 1 ? jsonResponse({}, 401) : tokenResponse()
        },
        [STYLE_URL]: () => jsonResponse(styleBody()),
      })
      const { app, next } = await buildApp()

      const failed = await request(app).get('/os-map/vector/style').expect(502)
      expect(failed.body).toEqual({ error: 'Map data is currently unavailable' })

      await request(app).get('/os-map/vector/style').expect(200)
      expect(tokenCalls).toBe(2)
      expect(next).not.toHaveBeenCalled()
    })
  })

  describe('logging', () => {
    it('uses the custom logger and never logs or returns the secret', async () => {
      routeFetch({
        [authUrl]: tokenResponse,
        [STYLE_URL]: () => jsonResponse(styleBody()),
        [SOURCE_URL]: () => jsonResponse({}, 500),
      })
      const { app, logger } = await buildApp()

      const res = await request(app).get('/os-map/vector/source').expect(502)

      expect(logger.info).toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('500'))
      const logged = allLoggedText(logger)
      const basic = Buffer.from(`key:${SECRET}`).toString('base64')
      for (const text of [logged, res.text, JSON.stringify(res.headers)]) {
        expect(text).not.toContain(SECRET)
        expect(text).not.toContain(basic)
        expect(text).not.toContain('os-token')
      }
    })
  })
})
