import test from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../app.js'

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

async function withServer(fetchImpl, fn) {
    const app = createApp({
        fetchImpl,
        getApiKey: () => 'test-client-id'
    })
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
        const { port } = server.address()
        await fn(`http://127.0.0.1:${port}`)
    } finally {
        await new Promise((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()))
        })
    }
}

test('GET /user/likes paginates liked tracks and playlists', async () => {
    const seenUrls = []
    const fetchImpl = async (url) => {
        seenUrls.push(url)
        const parsed = new URL(url)

        if (parsed.pathname === '/resolve') {
            assert.equal(parsed.searchParams.get('url'), 'https://soundcloud.com/alice')
            assert.equal(parsed.searchParams.get('client_id'), 'test-client-id')
            return jsonResponse({ id: 101, kind: 'user', username: 'alice' })
        }

        if (parsed.pathname === '/users/101/likes') {
            const offset = parsed.searchParams.get('offset')
            if (!offset) {
                return jsonResponse({
                    collection: [
                        { created_at: '2026-01-02T00:00:00Z', kind: 'like', track: { id: 1, title: 'Track 1' } },
                        { created_at: '2026-01-01T00:00:00Z', kind: 'like', playlist: { id: 2, title: 'Mix 1' } }
                    ],
                    next_href: 'https://api-widget.soundcloud.com/users/101/likes?offset=page2&limit=200',
                    query_urn: null
                })
            }
            if (offset === 'page2') {
                return jsonResponse({
                    collection: [
                        { created_at: '2025-12-31T00:00:00Z', kind: 'like', track: { id: 3, title: 'Track 3' } }
                    ],
                    next_href: null,
                    query_urn: null
                })
            }
        }

        throw new Error(`Unexpected URL: ${url}`)
    }

    await withServer(fetchImpl, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/user/likes?name=alice`)
        assert.equal(res.status, 200)
        const data = await res.json()
        assert.equal(data.collection.length, 3)
        assert.equal(data.collection[0].track.title, 'Track 1')
        assert.equal(data.collection[1].playlist.title, 'Mix 1')
        assert.equal(data.collection[2].track.title, 'Track 3')
        assert.equal(data.next_href, null)
        assert.ok(seenUrls.some((u) => u.includes('offset=page2') && u.includes('client_id=test-client-id')))
    })
})

test('GET /user/likes supports url parameter and limit', async () => {
    const fetchImpl = async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/resolve') {
            assert.equal(parsed.searchParams.get('url'), 'https://soundcloud.com/bob')
            return jsonResponse({ id: 202, kind: 'user', username: 'bob' })
        }
        if (parsed.pathname === '/users/202/likes') {
            const offset = parsed.searchParams.get('offset')
            if (!offset) {
                return jsonResponse({
                    collection: [
                        { kind: 'like', track: { id: 10, title: 'A' } },
                        { kind: 'like', track: { id: 11, title: 'B' } }
                    ],
                    next_href: 'https://api-widget.soundcloud.com/users/202/likes?offset=p2&limit=2'
                })
            }
            return jsonResponse({
                collection: [
                    { kind: 'like', track: { id: 12, title: 'C' } },
                    { kind: 'like', track: { id: 13, title: 'D' } }
                ],
                next_href: 'https://api-widget.soundcloud.com/users/202/likes?offset=p3&limit=2'
            })
        }
        throw new Error(`Unexpected URL: ${url}`)
    }

    await withServer(fetchImpl, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/user/likes?url=${encodeURIComponent('https://soundcloud.com/bob')}&limit=3`)
        assert.equal(res.status, 200)
        const data = await res.json()
        assert.equal(data.collection.length, 3)
        assert.deepEqual(data.collection.map((item) => item.track.id), [10, 11, 12])
    })
})

test('GET /user/following and aliases paginate followed accounts', async () => {
    const fetchImpl = async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/resolve') {
            return jsonResponse({ id: 303, kind: 'user', username: 'carol' })
        }
        if (parsed.pathname === '/users/303/followings') {
            const offset = parsed.searchParams.get('offset')
            if (!offset) {
                return jsonResponse({
                    collection: [
                        { id: 1001, kind: 'user', username: 'artist1' }
                    ],
                    next_href: 'https://api-widget.soundcloud.com/users/303/followings?offset=cursor1&limit=200'
                })
            }
            return jsonResponse({
                collection: [
                    { id: 1002, kind: 'user', username: 'artist2' }
                ],
                next_href: null
            })
        }
        throw new Error(`Unexpected URL: ${url}`)
    }

    await withServer(fetchImpl, async (baseUrl) => {
        for (const path of ['/user/following', '/user/followings', '/user/follows']) {
            const res = await fetch(`${baseUrl}${path}?name=carol`)
            assert.equal(res.status, 200)
            const data = await res.json()
            assert.deepEqual(data.collection.map((u) => u.username), ['artist1', 'artist2'])
            assert.equal(data.next_href, null)
        }
    })
})

test('GET /user/likes and /user/following handle missing params, invalid limit, and 404 users', async () => {
    const fetchImpl = async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/resolve') {
            if (parsed.searchParams.get('url')?.includes('missing')) {
                return jsonResponse({}, 404)
            }
            if (parsed.searchParams.get('url')?.includes('a-track')) {
                return jsonResponse({ id: 999, kind: 'track', title: 'Not a user' })
            }
        }
        throw new Error(`Unexpected URL: ${url}`)
    }

    await withServer(fetchImpl, async (baseUrl) => {
        for (const endpoint of ['/user/likes', '/user/following']) {
            const missingParam = await fetch(`${baseUrl}${endpoint}`)
            assert.equal(missingParam.status, 400)

            const badLimit = await fetch(`${baseUrl}${endpoint}?name=alice&limit=0`)
            assert.equal(badLimit.status, 400)

            const notFound = await fetch(`${baseUrl}${endpoint}?name=missing`)
            assert.equal(notFound.status, 404)

            const notAUser = await fetch(`${baseUrl}${endpoint}?url=${encodeURIComponent('https://soundcloud.com/a-track')}`)
            assert.equal(notAUser.status, 404)
        }
    })
})

test('GET /user/likes stops safely on repeated next_href', async () => {
    let calls = 0
    const fetchImpl = async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/resolve') {
            return jsonResponse({ id: 404, kind: 'user', username: 'loop' })
        }
        if (parsed.pathname === '/users/404/likes') {
            calls++
            return jsonResponse({
                collection: [{ kind: 'like', track: { id: calls, title: `T${calls}` } }],
                next_href: 'https://api-widget.soundcloud.com/users/404/likes?offset=same'
            })
        }
        throw new Error(`Unexpected URL: ${url}`)
    }

    await withServer(fetchImpl, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/user/likes?name=loop`)
        assert.equal(res.status, 200)
        const data = await res.json()
        assert.equal(calls, 2)
        assert.equal(data.collection.length, 2)
    })
})

test('existing /user, /song, and /playlist endpoints continue working', async () => {
    const fetchImpl = async (url) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/resolve') {
            const target = parsed.searchParams.get('url')
            if (target === 'https://soundcloud.com/alice') {
                return jsonResponse({ id: 101, kind: 'user', username: 'alice' })
            }
            if (target === 'https://soundcloud.com/alice/song') {
                return jsonResponse({ id: 555, kind: 'track', title: 'Song' })
            }
            if (target === 'https://soundcloud.com/alice/sets/mix') {
                return jsonResponse({ id: 777, kind: 'playlist', tracks: [{ id: 1, title: 'T1' }] })
            }
        }
        throw new Error(`Unexpected URL: ${url}`)
    }

    await withServer(fetchImpl, async (baseUrl) => {
        const userRes = await fetch(`${baseUrl}/user?name=alice`)
        assert.equal(userRes.status, 200)
        assert.equal((await userRes.json()).username, 'alice')

        const songRes = await fetch(`${baseUrl}/song?url=${encodeURIComponent('https://soundcloud.com/alice/song')}`)
        assert.equal(songRes.status, 200)
        assert.equal((await songRes.json()).title, 'Song')

        const plRes = await fetch(`${baseUrl}/playlist?url=${encodeURIComponent('https://soundcloud.com/alice/sets/mix')}`)
        assert.equal(plRes.status, 200)
        assert.equal((await plRes.json()).tracks.length, 1)
    })
})
