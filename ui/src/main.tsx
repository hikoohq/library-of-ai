import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  PaperToastProvider,
  UiBridgeProvider,
  createShellUiBridge,
  isEmbeddedHash,
} from "@hikoo-core/ai-weaver-ui/react";
import { LibraryApp } from "./LibraryApp.js";

function syncEmbeddedClass(): void {
  document.documentElement.classList.toggle(
    "is-embedded",
    isEmbeddedHash(window.location.hash),
  );
}

syncEmbeddedClass();
window.addEventListener("hashchange", syncEmbeddedClass);

const host = document.getElementById("app");
if (host) {
  createRoot(host).render(
    <StrictMode>
      <UiBridgeProvider bridge={createShellUiBridge()}>
        <PaperToastProvider>
          <LibraryApp />
        </PaperToastProvider>
      </UiBridgeProvider>
    </StrictMode>,
  );
}
