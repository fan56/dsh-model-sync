// Route topology for the opencode-go single-route (catalog-reuse) write shape.
//
// 0.12.0 collapsed the four protocol routes into ONE managed route: the host
// (dsh-llm-pi-ai) only reuses pi-ai's builtin catalog provider when a route
// carries NO `api` field, and pi-ai 1.6.0's opencode-go catalog entries each
// carry their own per-protocol baseUrl — so any baseURL written on the single
// route would point at the wrong endpoint. The plugin therefore manages only
// the `chat` route and treats the three old protocol routes as legacy cleanup
// targets.
//
// Pure constants only (07-design.md §6.2.2 as revised). No settings/IO here.

/** The route slots of the go topology. `chat` is the only managed route; the
 *  other three are legacy cleanup targets kept for `go.routes` compat. */
export type GoRouteSlot = 'chat' | 'msg' | 'resp' | 'google'

export const GO_ROUTE_SLOTS: readonly GoRouteSlot[] = ['chat', 'msg', 'resp', 'google']

/** Default route id per slot (design §6.2.6). The `chat` id names the single
 *  managed route; msg/resp/google name the legacy routes sync cleans up. */
export const GO_SLOT_ROUTES: Readonly<Record<GoRouteSlot, string>> = {
  chat: 'opencode-go',
  msg: 'opencode-go-msg',
  resp: 'opencode-go-resp',
  google: 'opencode-go-google',
}
