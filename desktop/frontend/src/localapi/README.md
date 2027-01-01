# Local read-only API panel

Integrate from the native app root:

```tsx
import {useLocalAPI,type LocalAPIBinding} from './localapi/useLocalAPI';
import {LocalAPISettings} from './localapi/LocalAPISettings';
import apiCss from './localapi/localapi.css?inline';

// Supply the three Wails wrappers only when the actual native bindings exist.
const api=useLocalAPI(localAPIBinding,section==='localapi');
<LocalAPISettings controller={api} locale={appearance.locale}/>;
```

Append `apiCss` to the preview's shadow-root stylesheet. Use `api.busy` if
the shell wants to guard navigation during enable/disable. If the page remains
mounted when navigating away, pass the second (visible) argument as shown;
do not merely conceal the panel via CSS without telling its controller.
Alternatively mount the hook and settings only inside the active page.

- No network client or automatic mutation exists here. A first page visit
  reads status, including when the service was already enabled. Enable
  requires authoritative off status and an explicit click. Disable is
  also explicit; it is available if status is unknown, so the owner need
  not depend on a successful status read to request shutdown.
- A malformed response or transport failure does not confirm enable/disable.
  The controller never automatically replays a mutation or says the
  listener stopped on failure. A later native status read can reconcile it.
- Only an explicit successful enable response can reveal a token. It is
  validated against the actual 32-byte base64url contract and only displayed
  as selectable text, not in URL, attribute, sample, log, clipboard API or
  persistence. Hiding it, refreshing status, disabling or leaving the page
  permanently removes that display; late responses cannot restore it after
  navigation or binding replacement. If lost, explicitly close and re-enable
  to rotate. JS strings cannot promise forensic memory zeroization.
- Status must indicate read-only mode and, when enabled, an exact
  `127.0.0.1:<port>` listener. No raw error or arbitrary address is rendered.
  The example and route list are static, with intentional compatibility,
  MCP and browser automation gaps identified in all three locales.

Verification from `desktop/frontend/`:
```sh
npm run typecheck
node --experimental-strip-types --test src/localapi/tests/*.test.mjs
```

Tests use Vite-bundled React and synthetic JSDOM bindings, including malformed
responses, duplicate actions, uncertainty, navigation races, token lifecycle,
and zh-CN/en/ru labels. They do not activate an actual API listener, invoke a
native browser, use network/clipboard services or write browser storage.
