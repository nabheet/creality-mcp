# Control-shape excerpts from the printer's served web UI (fetched 2026-12-28)

Source: `http://<printer-host>/static/js/app.b05d1c1a.js` on the printer (SHA-256 in README).
Minified expressions quoted verbatim:

- Light: `sendMsg({method:"set",params:{lightSw:+e.value}})`
- Speed: `sendMsg({method:"set",params:{setFeedratePct:+t}})`
- Fans: `sendMsg({method:"set",params:{fan:+e.value}})`, `fanCase:+e.value`,
  `fanAuxiliary:+e.value`; model fan speed via `gcodeCmd:"M106 P2 S"+Math.round(n)`
- Temperatures: `sendMsg({method:"set",params:{nozzleTempControl:+t}})` and
  `sendMsg({method:"set",params:{bedTempControl:{num:e.idx,val:+t}}})` (bed indexes guarded by
  [0,1,2] in the same function)
- Power recovery and error clear (material dialog handlers):
  `sendMsg({method:"set",params:{pause:0}})`, `repoPlrStatus:1`,
  `sendMsg({method:"set",params:{stop:0}})`, `repoPlrStatus:0`; the error dialog reboot button
  sends `restartFirmware:1` or `cleanErr:1`; the Klipper reset flow sends `restartKlipper:1`
  then `restartFirmware:1`
- Bed mesh clear: `sendMsg({method:"set",params:{rmProbedMatrix:1}})`
- History delete: `sendMsg({method:"set",params:{deleteHistory:e}})` where `e` is an id array
  from the selection
- File delete: `opGcodeFile:"deleteprt:"+t+"/"+e`; rename:
  ``opGcodeFile:`renameprt:${n}/${t}:${n}/${e}` ``
- Print objects: poll `sendMsg({method:"get",params:{reqPrintObjects:1}})` every 2 s; exclude
  sends `excludeObjects:[e]`
- Z offset: `setZOffset:"-"+moveUnitsZ` / `"+"+moveUnitsZ`, then `savePara:1` (moveUnitsZ
  default "0.005")
- Homing: `autohome:"X Y"`, `"X"`, `"Y"`, `"Z"`, `"X Y Z"`
- Jog: `setPosition:"X-"+moveUnits+" F3000"`, `"X"+moveUnits+" F3000"`,
  `setPosition:"Z-"+moveUnits+" F600"` (moveUnits default "0.1")
- Reads: `reqGcodeFile:1`, `reqHistory:1`, `reqPrintObjects:1`, `reqProbedMatrix:1`,
  `ReqPrinterPara:1` (polled every 1 s while the movement dialog is open)

Live response shapes for the read tools were additionally probed read-only on 2026-12-28
(retGcodeFileInfo2 entries, historyList, probedMatrix, current_object/objects fields); see
README.
