# StreamX IPTV Player

A responsive personal IPTV web player for playlists and provider accounts the user is authorized to access.

## Included
- StreamX responsive dark UI for desktop, mobile and tablet
- M3U/M3U8 URL import and local M3U file upload with EXTINF metadata parsing
- Xtream Codes login flow for live channels, VOD catalogue and series catalogue
- HLS playback using hls.js, native HLS fallback, player controls and fullscreen support through browser controls
- Channel categories, search, favorites and recently watched history
- XMLTV EPG import and programme list
- Browser-session state for loaded playlists, favorites and history; player preferences persist locally
- Express API for playlist, Xtream and XMLTV retrieval with request limits, URL validation and private-network DNS checks

## Run locally
Requires Node.js 20 or newer.

```bash
npm install
npm run dev
```

Open the local Vite URL printed in the terminal. The API runs on port 3000 and the Vite dev server on port 5173; for local development configure a Vite proxy for `/api` to `http://localhost:3000`, or run the production server after building.

## Production
```bash
npm install
npm run build
npm start
```

Set `PORT` as required by the hosting platform. The Express server serves the production `dist` folder and API from the same origin. Use HTTPS in production.

## Important notes
- This is a player, not an IPTV content provider. No channels, movies, credentials, paid streams or copyrighted playlists are bundled.
- Add only playlists and streams you own or are authorized to access.
- Browser playback depends on provider stream format, codec support, network access and provider restrictions. Some providers block browser playback or cross-origin requests.
- Xtream credentials are submitted to the app server for provider API calls and are not written to localStorage. M3U URL contents and channel lists are stored in this browser's localStorage; treat the browser profile as private.
- This initial standalone implementation retrieves live/VOD/series catalogues and displays series metadata. Series catalogue metadata is displayed; provider-specific episode-detail retrieval and advanced EPG grid/timeline are not implemented in this version.
- Hosting providers must allow outbound HTTPS requests to the user's IPTV/EPG host. The API deliberately blocks private and loopback network destinations.
