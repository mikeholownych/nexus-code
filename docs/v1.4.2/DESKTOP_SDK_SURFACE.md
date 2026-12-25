# Desktop scoped waiver SDK surface

These rows extend the [SidecarClient surface inventory](../v1.4.0/SDK.md#sidecarclient-surface). The SDK parity test checks the combined inventories against the current protocol.

| Message | Kind | Surface | Reason |
|---|---|---|---|
| `waiver.request` | command | exposed | SidecarClient sends this experimental command through requestScopedWaiver for a matching pending action. |
| `waiver.decide` | command | exposed | SidecarClient sends this experimental command through decideScopedWaiver for a matching pending action. |
| `waiver.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `waiver.disposition` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
