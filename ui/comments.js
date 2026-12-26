import { ago, h, icon, ICONS, store } from "./store.js";

class NigmaComments extends HTMLElement {
  connectedCallback() {
    this.render();
    store.addEventListener("change", () => this.render());
  }

  render() {
    this.innerHTML = "";
    const threads = (store.fileData?.comments || []).filter(
      (c) => store.showResolved || !c.resolved
    );
    const openCount = store.openCommentsCount;
    const sessions = store.meta.sessions || [];
    const activeSession = sessions.find((s) => s.id === store.selectedSessionId);

    const head = h(
      "div",
      { class: "side-head" },
      h("span", { class: "head-title" }, `Comments${openCount ? ` (${openCount})` : ""}`),
      h(
        "button",
        {
          class: "text-btn",
          "aria-pressed": String(store.showResolved),
          onClick: () => {
            store.showResolved = !store.showResolved;
            store.emit("change");
          },
        },
        "Resolved"
      ),
      h(
        "button",
        {
          class: "icon-btn",
          title: "Close",
          onClick: () => store.setCommentsOpen(false),
        },
        icon(ICONS.close)
      )
    );

    const list = h("div", { class: "side-scroll" });
    if (threads.length === 0) {
      list.append(
        h("div", { class: "side-note" }, "Press C and click on the canvas to leave a comment.")
      );
    } else {
      for (const t of threads) {
        const first = t.messages[0];
        list.append(
          h(
            "button",
            {
              class: `thread-card ${t.resolved ? "resolved" : ""} ${store.openThreadId === t.id ? "on" : ""}`,
              onClick: () => {
                store.emit("focus-thread", { threadId: t.id });
                if (window.innerWidth <= 720) store.setCommentsOpen(false);
              },
            },
            h(
              "div",
              { class: "thread-top" },
              h("span", {}, `${t.frame || "Canvas"} · ${ago(first?.at || "")}`),
              t.element?.selector && h("span", { class: "thread-el" }, t.element.selector)
            ),
            h("div", { class: "thread-body" }, first?.text || ""),
            t.messages.length > 1 &&
              h("div", { class: "thread-top" }, `${t.messages.length - 1} repl${t.messages.length === 2 ? "y" : "ies"}`)
          )
        );
      }
    }

    // Footer: Agent Session Picker + Send to Agent
    const foot = h("div", { class: "side-foot" });
    if (sessions.length === 0) {
      foot.append(h("div", { class: "side-note" }, "No running agent session on this machine."));
    } else {
      const sel = h(
        "select",
        {
          "aria-label": "Target agent session",
          onChange: (e) => {
            store.selectedSessionId = e.target.value;
            this.render();
          },
        },
        ...sessions.map((s) =>
          h(
            "option",
            { value: s.id, selected: s.id === store.selectedSessionId },
            `${s.name} (${s.cli} · ${s.phase})`
          )
        )
      );

      const sendBtn = h(
        "button",
        {
          class: "btn primary",
          disabled: openCount === 0,
          onClick: async () => {
            sendBtn.disabled = true;
            try {
              await store.sendReq("tell", {
                fileId: store.fileId,
                sessionId: store.selectedSessionId,
              });
              store.toast(`Sent ${openCount} open comment(s) to ${activeSession?.name || "agent"}.`);
            } catch (err) {
              if (err.data?.busy) {
                const force = confirm(`${err.message}\n\nSend anyway?`);
                if (force) {
                  await store
                    .sendReq("tell", {
                      fileId: store.fileId,
                      sessionId: store.selectedSessionId,
                      force: true,
                    })
                    .then(() => store.toast("Sent to agent."))
                    .catch((e2) => store.toast(e2.message));
                }
              } else {
                store.toast(err.message);
              }
            } finally {
              sendBtn.disabled = openCount === 0;
            }
          },
        },
        openCount > 0 ? `Send ${openCount} to agent` : "No open comments"
      );

      foot.append(
        h(
          "div",
          { class: "session-row" },
          h("span", { class: `dot ${activeSession?.phase || ""}` }),
          h("span", {}, activeSession ? `${activeSession.cli} · ${activeSession.phase}` : "Agent")
        ),
        sel,
        sendBtn
      );
    }

    this.append(head, list, foot);
  }
}

customElements.define("nigma-comments", NigmaComments);
