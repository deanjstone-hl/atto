// atto1 charge widget (atto/50) for Scriptable.
//
// The widget refresh calls GET /api/collect/peek: the latest stored reading, read-only. It files
// no trigger, so an iOS refresh never wakes the car. A tap on the widget runs the "Charge check"
// Shortcut instead, which files a `manual` trigger (see docs/carplay-shortcut.md).
//
// The peek URL and the phone token are kept in the Scriptable Keychain, never in this file. Store
// them once, in the Scriptable app's console. The token values are the Client ID and Secret of the
// Bitwarden item "atto1 CarPlay trigger (Access service token)"; the URL is the peek path of the
// atto1 Worker (the same host as the Shortcuts, path /api/collect/peek):
//   Keychain.set("atto1-peek-url", "<https://.../api/collect/peek>")
//   Keychain.set("atto1-client-id", "<Client ID>")
//   Keychain.set("atto1-client-secret", "<Client Secret>")

const PEEK_URL_KEY = "atto1-peek-url"
const CHARGE_CHECK_TAP_URL = "shortcuts://run-shortcut?name=Charge%20check"
const CLIENT_ID_KEY = "atto1-client-id"
const CLIENT_SECRET_KEY = "atto1-client-secret"
const REFRESH_MINUTES = 15
const REQUEST_TIMEOUT_SECONDS = 20

const hasSettings = () =>
  [PEEK_URL_KEY, CLIENT_ID_KEY, CLIENT_SECRET_KEY].every((key) => Keychain.contains(key))

const fetchPeek = async () => {
  const request = new Request(Keychain.get(PEEK_URL_KEY))
  request.method = "GET"
  request.timeoutInterval = REQUEST_TIMEOUT_SECONDS
  request.headers = {
    "CF-Access-Client-Id": Keychain.get(CLIENT_ID_KEY),
    "CF-Access-Client-Secret": Keychain.get(CLIENT_SECRET_KEY),
  }
  const answer = await request.loadJSON()
  if (request.response.statusCode !== 200) {
    throw new Error(`atto1 answered ${request.response.statusCode}`)
  }
  return answer
}

const formatReadAt = (readAt) => {
  if (readAt === null) return "no reading yet"
  return new Date(readAt).toLocaleString("en-AU", { dateStyle: "short", timeStyle: "short" })
}

const addLine = (widget, text, size, weight = "regular") => {
  const line = widget.addText(text)
  line.font = weight === "bold" ? Font.boldSystemFont(size) : Font.systemFont(size)
  line.lineLimit = 1
  line.minimumScaleFactor = 0.6
  return line
}

const buildWidget = (peek) => {
  const widget = new ListWidget()
  widget.url = CHARGE_CHECK_TAP_URL
  widget.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60 * 1000)

  if (peek.soc_pct === null) {
    addLine(widget, "ATTO 1", 14, "bold")
    addLine(widget, "No reading stored yet", 13)
    return widget
  }

  addLine(widget, "ATTO 1", 14, "bold")
  addLine(widget, `${peek.soc_pct}%`, 40, "bold")
  addLine(widget, `${peek.range_km} km range`, 14)
  addLine(widget, peek.charging ? "Charging" : "Not charging", 14)
  if (peek.charging && peek.charge_energy_kwh !== null) {
    addLine(widget, `${peek.charge_energy_kwh} kWh in`, 13)
  }
  widget.addSpacer()
  addLine(widget, `Read ${formatReadAt(peek.read_at)}`, 11)
  return widget
}

const buildErrorWidget = (message) => {
  const widget = new ListWidget()
  widget.url = CHARGE_CHECK_TAP_URL
  widget.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60 * 1000)
  addLine(widget, "ATTO 1", 14, "bold")
  addLine(widget, message, 13)
  return widget
}

const main = async () => {
  if (!hasSettings()) {
    return buildErrorWidget("Store the URL and token in the Keychain first (see the script header)")
  }
  try {
    return buildWidget(await fetchPeek())
  } catch (error) {
    console.error("atto1 charge widget: the peek failed", error)
    return buildErrorWidget("No answer from atto1; will retry")
  }
}

const widget = await main()
if (config.runsInWidget) {
  Script.setWidget(widget)
} else {
  await widget.presentSmall()
}
Script.complete()
