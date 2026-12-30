# Timelapse listing and download evidence (recorded 2026-12-29)

## List request source

Source: Creality Print 7.3.4.6465, application bundle
`Contents/Resources/web/deviceMgr/assets/D-MKTaRJ.js`
(SHA-256 `d09c6782acc07fda5a844688c1f70169e120eda441d9c9b18974a50ca0839a85`),
component `DeviceTimeLapseVideos`. Minified source excerpt:

```js
Ce=()=>{var $e;const Fe=dataCenter.getPrinter(n.address);($e=Fe==null?void 0:Fe.socket)==null||$e.sendMsg({method:"get",params:{reqElapseVideoList:1}})}
```

The component binding in the same bundle is:

```js
_sfc_main$k={__name:"DeviceTimeLapseVideos",props:{address:{type:String,default:()=>""}},setup(r){
```

Binding is by bundle location, not a contiguous excerpt: the `_sfc_main$k` component
binding and the sender and watcher expressions quoted in this section all occur in the same
SHA-256-identified minified bundle file (variables are minified). Within that bundle, the
component reads the reply from `data.elapseVideoList`
(`watch(()=>{var Fe;return(Fe=le.value.data)==null?void 0:Fe.elapseVideoList},...)`) and
renders the fields `Oe.videoname`, `Oe.size`, `Oe.starttime`, and `Oe.duration` (with
`Oe.name` split on `"gcodes/"` for the gcode filename).

A maintainer-recorded read-only probe against the printer over `ws://<host>:9999` with the
same `get` request returned `elapseVideoList` with 50 entries. Observed entry fields:
`cover`, `dateTime`, `duration`, `gcodename`, `id`, `interval`, `location`, `name`,
`printId`, `printtime`, `render`, `size`, `starttime`, `upload`, `video`, `videoid`,
`videoname`. The raw reply was not stored in this repository. No printer state was changed
by the probe.

## Download endpoint

Sanitized header record from a read-only `HEAD /downloads/video/<videoName>` request with a
numeric `.mp4` name (`curl -I`, 2026-12-29):

```text
HTTP/1.1 200 OK
Accept-Ranges: bytes
Access-Control-Allow-Origin: *
Connection: keep-alive
Content-Length: <video size in bytes>
Content-Type: video/mp4
Date: <date>
Etag: "<etag>"
Last-Modified: <date>
Server: libhv/1.3.3
```

The maintainer-recorded full GET download returned the same headers and a body whose length
matched `Content-Length`; that download was not repeated for this record. A maintainer-recorded
ranged GET (`curl -r 0-0`) returned a 200 response with the full `Content-Length`; curl
received 103730792 bytes before a 20-second timeout, so the response was not a single-byte
partial body. The client therefore uses plain GET and does not send Range. A
maintainer-recorded `GET /downloads/video/` (directory path) returned a 200 non-HTML response
with `Content-Length: 4096`; it is not used for listing.
