import { createPetMenu, menuCss } from './context-menu.js'

const api = window.petMenuAPI
const padding = 8
const styles = new CSSStyleSheet()
styles.replaceSync(`${menuCss}
  :root { color-scheme: light dark; }
  body { margin: 0; overflow: hidden; user-select: none; }
  .deepfish-context-menu {
    inset: ${padding}px ${padding}px auto;
    width: auto;
    max-height: calc(100vh - ${padding * 2}px);
  }
`)
document.adoptedStyleSheets = [...document.adoptedStyleSheets, styles]

const initial = await api.getState()
const { element } = createPetMenu({
  lang: document.documentElement.lang,
  getState: () => initial,
  setSize: api.setSize,
  setPresentation: api.setPresentation,
  setAppearance: api.setAppearance,
  actions: initial.actions.map(({ id, ...action }) => ({ ...action, onClick: () => api.runAction(id) })),
  close: api.close,
})
document.body.append(element)

let previousHeight = 0
function fit() {
  const borderHeight = element.offsetHeight - element.clientHeight
  const height = element.scrollHeight + borderHeight + padding * 2
  if (height === previousHeight) return
  previousHeight = height
  api.fit(height).catch(() => {})
}
const observer = new ResizeObserver(fit)
observer.observe(element)
new MutationObserver(fit).observe(element, { childList: true, characterData: true, subtree: true })
fit()

window.addEventListener('pointerdown', (event) => {
  if (!element.contains(event.target)) api.close()
})
window.addEventListener('contextmenu', (event) => event.preventDefault())
element.focus({ preventScroll: true })
