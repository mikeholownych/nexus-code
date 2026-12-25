# Desktop scoped waiver SDK surface

These rows extend the SidecarClient surface inventory in [SDK §15.3](../v1.4.0/SDK.md#153-surface-and-compatibility). The SDK parity test checks the combined inventories against the current protocol.

| Message | Kind | Surface | Reason |
|---|---|---|---|
| `waiver.request` | command | exposed | SidecarClient sends this experimental command through requestScopedWaiver for a matching pending action. |
| `waiver.decide` | command | exposed | SidecarClient sends this experimental command through decideScopedWaiver for a matching pending action. |
| `waiver.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `waiver.disposition` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
