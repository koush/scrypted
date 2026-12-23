# WebRTC exchange: participants and direction

| Participant | Side | Provides | Offerer | Answerer | Notes |
| --- | --- | --- | --- | --- | --- |
| HomeKit Secure Video 3 (iOS Home app / home hub) | Viewer | A session for the accessory; returns the SDP answer | Scrypted WebRTC sink | HomeKit | Proxied; offer is filtered to H.265 only; capabilities are video H.265 then H.264, audio Opus then PCMU then PCMA; SFrame enabled; trickle ICE disabled |
| Alexa | Viewer | An SDP offer from the Alexa directive | Alexa | Scrypted WebRTC sink | Proxied; trickle ICE disabled; screen 1920x1080 |
| Google Home (cloud/local signaling) | Viewer | An SDP offer | Google/Cast viewer | Scrypted WebRTC sink, or the camera cloud for a native WebRTC camera | Not proxied; trickle ICE disabled |
| Google Home (Cast receiver browser) | Viewer | A browser WebRTC session | Cast receiver browser | Scrypted WebRTC sink, or the camera cloud for a native WebRTC camera | Browser capabilities and screen; screen forced to 1280x720 |
| Chromecast | Viewer | A browser WebRTC session from the Cast receiver | Cast receiver browser | Scrypted WebRTC sink | Browser capabilities and screen; screen forced to 1280x720 |
| Browser viewers (management console) | Viewer | A browser WebRTC session | Viewer browser | Scrypted WebRTC sink | Browser capabilities, user agent, and screen |
| Ring (WebSocket live-view endpoint) | Camera | A WebRTC session through Ring cloud's signaling WebSocket | Scrypted WebRTC source | Ring cloud | Used when the session has no video capabilities (including Scrypted's source session) or the camera has Ring Edge enabled; offer is sent in the live-view message; Ring cloud answers H.264 and reports transcoding for native H.265 cameras |
| Ring (browser live-view endpoint) | Camera | A WebRTC session through Ring cloud's REST live-view endpoint | Incoming session with video capabilities (browser/Cast viewer) | Ring cloud | Used when the session advertises video capabilities and the camera is not Ring Edge; the caller's offer is sent to the REST live-view call and Ring cloud returns the answer |
| Nest | Camera | A WebRTC session through Google Nest | Scrypted WebRTC source or a browser viewer | Google Nest | Trickle ICE disabled |
| Arlo | Camera | A WebRTC session through Arlo SIP/WebRTC | Scrypted WebRTC source (or other incoming session) | Arlo SIP/WebRTC endpoint | Advertises WebRTC signaling only when the camera supports SIP WebRTC streaming; the camera asks the incoming session for its offer, gathers its ICE candidates, and returns Arlo's answer |
| Browser camera | Camera | A browser camera WebRTC session | Scrypted WebRTC source | Browser camera page | Camera page negotiates through the forwarded session |
