import express from 'express'
import fetch from 'node-fetch'
import jsdom from 'jsdom'
const { JSDOM } = jsdom

const WIDGET_API_BASE = 'https://api-widget.soundcloud.com'
const DEFAULT_PAGE_LIMIT = 200

class HttpError extends Error {
    constructor(status, message) {
        super(message)
        this.status = status
    }
}

function resolveUserTarget(query) {
    if (typeof query.url === 'string' && query.url.trim()) {
        return query.url.trim()
    }
    if (typeof query.name === 'string' && query.name.trim()) {
        const cleanName = query.name.trim().replace(/^\/+/, '')
        if (cleanName) {
            return `https://soundcloud.com/${encodeURIComponent(cleanName)}`
        }
    }
    return null
}

function parseLimit(rawLimit) {
    if (rawLimit === undefined || rawLimit === '') {
        return null
    }
    const parsed = Number(rawLimit)
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new HttpError(400, "Invalid 'limit' query parameter; must be a positive integer")
    }
    return parsed
}

/**
 * Creates the Express application with configurable fetch and API key lookup.
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] Fetch implementation (defaults to node-fetch)
 * @param {Function} [options.getApiKey] Returns the active SoundCloud client_id
 * @returns {import('express').Express}
 */
export function createApp({ fetchImpl = fetch, getApiKey = () => undefined } = {}) {
    const app = express()

    app.use((req, res, next) => {
        res.header('Access-Control-Allow-Origin', '*')
        next()
    })

    app.delete('/', (req, res) => {
        console.log(req.method)
    })

    /**
     * Returns object from the SoundCloud WidgetAPI (e.g. passing the URL of a playlist, returns a playlist object)
     * @param {string} url full SoundCloud URL (e.g. https://soundcloud.com/shelter12kollektiv/dariush-mjs-kassette)
     * @returns {Promise<object>} object from soundcloud
     */
    async function getJsonFromWidgetAPI(url) {
        try {
            const response = await fetchImpl(
                `${WIDGET_API_BASE}/resolve?url=${encodeURIComponent(url)}&format=json&client_id=${encodeURIComponent(getApiKey())}`
            )
            const data = await response.json()
            return data
        } catch (e) {
            console.error(e)
        }
    }

    /**
     * Returns song object by passing the ID of a song
     * @param {number} songID ID of a song (e.g: 835788787)
     * @returns {Promise<object>} song object
     */
    async function getMissingTrack(songID) {
        try {
            const raw = await fetchImpl('https://w.soundcloud.com/player/?url=https%3A//api.soundcloud.com/tracks/' + songID)
            const response = await raw.text()
            const dom = new JSDOM(response)
            const foundURL = [...dom.window.document.querySelectorAll('head > link')].find(el => el.rel == 'canonical').href
            console.log('🔗 scraped link:', foundURL)
            const song = await getJsonFromWidgetAPI(foundURL)
            return song
        } catch (e) {
            console.error(e)
        }
    }

    async function fetchWidgetJson(url) {
        const apiKey = getApiKey()
        if (!apiKey) {
            throw new HttpError(503, 'SoundCloud API key is not initialized yet')
        }
        const parsedUrl = new URL(url)
        parsedUrl.searchParams.set('client_id', apiKey)

        const response = await fetchImpl(parsedUrl.toString())
        if (response.status === 404) {
            return null
        }
        if (!response.ok) {
            throw new HttpError(502, `Upstream SoundCloud API error (${response.status})`)
        }
        return response.json()
    }

    async function resolveUser(targetUrl) {
        const resolveUrl = `${WIDGET_API_BASE}/resolve?url=${encodeURIComponent(targetUrl)}&format=json`
        const user = await fetchWidgetJson(resolveUrl)
        if (!user || !user.id || (user.kind && user.kind !== 'user')) {
            throw new HttpError(404, 'User not found')
        }
        return user
    }

    async function fetchPaginatedCollection(initialUrl, limit) {
        const collection = []
        const visitedUrls = new Set()
        let nextUrl = initialUrl
        let lastNextHref = null

        while (nextUrl) {
            if (visitedUrls.has(nextUrl)) {
                break
            }
            visitedUrls.add(nextUrl)

            const page = await fetchWidgetJson(nextUrl)
            if (!page || !Array.isArray(page.collection) || page.collection.length === 0) {
                lastNextHref = null
                break
            }

            collection.push(...page.collection)
            lastNextHref = page.next_href || null

            if (limit !== null && collection.length >= limit) {
                break
            }
            nextUrl = lastNextHref
        }

        if (limit !== null && collection.length > limit) {
            return {
                collection: collection.slice(0, limit),
                next_href: null
            }
        }

        return {
            collection,
            next_href: lastNextHref
        }
    }

    function createUserCollectionHandler(resource, logLabel) {
        return async (req, res) => {
            try {
                const targetUrl = resolveUserTarget(req.query)
                if (!targetUrl) {
                    return res.status(400).json({ error: "Missing 'name' or 'url' query parameter" })
                }

                const limit = parseLimit(req.query.limit)
                const user = await resolveUser(targetUrl)
                const pageLimit = limit !== null ? Math.min(limit, DEFAULT_PAGE_LIMIT) : DEFAULT_PAGE_LIMIT
                const initialUrl = `${WIDGET_API_BASE}/users/${user.id}/${resource}?limit=${pageLimit}&linked_partitioning=1`
                const result = await fetchPaginatedCollection(initialUrl, limit)

                console.log(logLabel, req.query.name || req.query.url)
                res.json(result)
            } catch (err) {
                if (err instanceof HttpError) {
                    return res.status(err.status).json({ error: err.message })
                }
                console.error(err)
                res.status(500).json({ error: `Failed to fetch user ${resource}` })
            }
        }
    }

    // Response: playlist object (e.g. for request: https://yourdomain.com/playlist?url=https://soundcloud.com/shelter12kollektiv/sets/sheltercast)
    app.get('/playlist', (req, res) => {
        getJsonFromWidgetAPI(req.query.url)
            .then(parsedJSON => {
                let foundTracksPromises = parsedJSON.tracks.map(track => {
                    if (!track.title) {
                        return getMissingTrack(track.id).then(foundTrack => {
                            return foundTrack
                        })
                    } else {
                        return track
                    }
                })
                Promise.all(foundTracksPromises).then((foundTracks) => {
                    parsedJSON.tracks = foundTracks
                    console.log('🗒️ request for playlist:', req.query.url)
                    res.json(parsedJSON)
                })
            })
            .catch(console.error)
    })

    // Response: user info (e.g. for request: https://yourdomain.com/user?name=shetler12kollektiv)  <-- Username NOT URL!
    app.get('/user', (req, res) => {
        getJsonFromWidgetAPI(`https://soundcloud.com/${req.query.name}`)
            .then(user => {
                console.log('👤 request for user:', req.query.name)
                res.json(user)
            })
            .catch(console.error)
    })

    // Response: items liked by user (tracks and playlists)
    app.get('/user/likes', createUserCollectionHandler('likes', '❤️ request for user likes:'))

    // Response: accounts followed by user
    app.get(
        ['/user/following', '/user/followings', '/user/follows'],
        createUserCollectionHandler('followings', '👥 request for user following:')
    )

    // Response: song info (e.g. for request: https://yourdomain.com/song?url=https://soundcloud.com/shelter12kollektiv/dariush-mjs-kassette)
    app.get('/song', (req, res) => {
        getJsonFromWidgetAPI(
            req.query.url
        ).then(async (song) => {
            console.log('🎶 request for song:', req.query.url)
            res.json(song)
        })
            .catch(console.error)
    })

    return app
}
