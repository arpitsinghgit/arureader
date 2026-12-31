import ReactDOM from "react-dom/client";
import App from "./App";

// No StrictMode: its dev-mode double-mount cancels in-flight PDF loads.
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<App />);
