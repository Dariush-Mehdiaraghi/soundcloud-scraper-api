import soundCloudScraper from 'soundcloud-scraper'
const { keygen } = soundCloudScraper
import { createApp } from './app.js'

const PORT = process.env.PORT || 3000
let APIkey

const app = createApp({
    getApiKey: () => APIkey
})

keygen().then(key => {
    APIkey = key
    app.listen(PORT, () => console.log(`👂 listening on ${PORT}`))
    console.log('🔑 key generated:', key)
})
