# State-label evidence (fetched 2026-12-28, local date)

## Primary source: printer's served web UI (labels 0-5)

Fetched read-only from `http://<printer-host>/static/js/app.b05d1c1a.js` on the printer
(SHA-256 d14c8881d145b1d06a2de69e4999d1949c501879199cf7a895fe68da9757dfca, recorded in
README). The print-status component defines:

    statusArr:["Printing stopped","Printing","printing complete",
    "Printing failed","print abort","Printing Paused"]

Index mapping: 0 stopped(idle), 1 Printing, 2 complete, 3 failed, 4 abort(stopped), 5 Paused.
The component copies the wire `state` field straight into this array index
(s.printStatus = state).

## Secondary source: community protocol notes (labels 6-8, idle gate)

ChestnutLabs/printer-protocol-orchard protocols/creality.md, "State (native `state` int ->
normalized)" table, read from the vendor frontend's write-gate logic:

    | 0 | idle / processing | standby |
    | 1 | printing | printing |
    | 2 | complete | complete |
    | 3 | failed | error |
    | 4 | abort / stopped | cancelled |
    | 5 | paused | paused |
    | 6 | pausing / paused-variant | paused (busy edge) |
    | 7 | busy (stopping / homing?) | busy |
    | 8 | printing-variant (recovery?) | printing (busy edge) |

The frontend treats state in {1,5,8} as printing in progress and {5,6} as paused; deviceState
is a separate integer (1 = busy). Fetched 2026-12-28 from
<https://raw.githubusercontent.com/ChestnutLabs/printer-protocol-orchard/main/protocols/creality.md>.

README keeps the "not verified on this printer" qualifier for labels 6-8 and the idle gate,
since only printing (state 1) was observed live on this unit.
