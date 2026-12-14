import { hydrateRoot } from "react-dom/client"
import TermsApp from "./TermsApp.tsx"
import "./styles.css"

hydrateRoot(document.getElementById("root")!, <TermsApp />)
