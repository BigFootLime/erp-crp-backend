import request from 'supertest'
import { describe, it, expect, vi } from 'vitest'
import app from '../config/app' // adapte si le chemin change
import * as checkDrive from '../utils/checkNetworkDrive'

// Mock du checkNetworkDrive pour éviter l'erreur console
vi.mock('../utils/checkNetworkDrive', () => ({
    checkNetworkDrive: vi.fn(() => Promise.resolve())
}))

describe('Test de l\'application Express CERP', () => {
    it('✅ GET / doit renvoyer un message de confirmation', async () => {
        const res = await request(app).get('/')
        expect(res.status).toBe(200)
        expect(res.text).toContain('Backend CERP en ligne')
    })

    it('✅ GET /api/v1 doit répondre correctement', async () => {
        const res = await request(app).get('/api/v1')
        expect(res.status).toBe(200)
        expect(res.text).toContain('Backend CERP en ligne en V1')
    })

    it('🌐 Test CORS headers', async () => {
        const origin = 'http://localhost:5173'
        const res = await request(app).get('/').set('Origin', origin)
        expect(res.headers['access-control-allow-origin']).toBe(origin)
        expect(res.headers['access-control-allow-credentials']).toBe('true')
        expect(String(res.headers['vary'] ?? '')).toContain('Origin')
    })

    it('accepte la session tablette uniquement depuis une origine autorisée', async () => {
        const path = '/api/v1/production/station/bootstrap'
        const preflight = (origin: string) => request(app).options(path).set('Origin', origin)
            .set('Access-Control-Request-Method', 'GET')
            .set('Access-Control-Request-Headers', 'authorization,x-station-session')

        const allowed = await preflight('http://localhost:5173')
        expect(allowed.status).toBe(204)
        expect(allowed.headers['access-control-allow-headers'].toLowerCase().split(',')).toContain('x-station-session')
        const blocked = await preflight('https://unrelated.example.invalid')
        expect(blocked.headers).not.toHaveProperty('access-control-allow-origin')
    })

    it('🪪 Vérifie les en-têtes sécurisés de Helmet', async () => {
        const res = await request(app).get('/')
        expect(res.headers).toHaveProperty('x-dns-prefetch-control')
        expect(res.headers).toHaveProperty('x-frame-options')
        expect(res.headers).toHaveProperty('strict-transport-security')
    })
})
