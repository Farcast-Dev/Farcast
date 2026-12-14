import { renderToString } from "react-dom/server"
import App from "./App.tsx"
import TermsApp from "./TermsApp.tsx"

export const pages = {
  "index.html": () => renderToString(<App />),
  "terms.html": () => renderToString(<TermsApp />),
}
