// Nigma v2 - Entrypoint: loads Web Components and connects Sadeem events.
import { store } from "./store.js";
import "./sidebar.js";
import "./canvas.js";
import "./comments.js";
import "./hud.js";

const S = window.sadeem || null;

const scrim = document.getElementById("scrim");
scrim?.addEventListener("click", () => {
  store.setSideOpen(false);
  store.setCommentsOpen(false);
});

window.addEventListener("resize", () => store.syncLayoutClasses());
store.syncLayoutClasses();

if (S) {
  S.sub("nigma.*", (ev) => {
    if (S.machine && ev.machine && ev.machine !== S.machine) return;
    if (ev.topic === "nigma.changed") {
      void store.loadMeta(ev.data?.focus);
    } else if (ev.topic === "nigma.res") {
      const res = ev.data;
      if (!res?.id) return;
      const pending = store.pendingReqs.get(res.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      store.pendingReqs.delete(res.id);
      if (res.ok) pending.resolve(res.data);
      else pending.reject(Object.assign(new Error(res.error || "Failed"), { data: res.data }));
    }
  });
}

void store.loadMeta().then(() => store.emit("fit-all"));
