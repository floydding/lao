import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main>
      <h1>Lao</h1>
      <p>Frontend is ready.</p>
    </main>
  </StrictMode>,
);
