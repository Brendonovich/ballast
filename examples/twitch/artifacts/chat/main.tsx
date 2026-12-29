import { createMemo, For, Loading } from "solid-js";
import { render } from "@solidjs/web";
import { createArtifact } from "@ballast/artifact";
import { collect, query } from "@ballast/artifact/solid";
import { ChatApi, type ChatLine } from "../../src/api.ts";

const style = `
  :root { color-scheme: dark; font-family: ui-sans-serif, system-ui, sans-serif; background: #0b1020; color: #e6edf7; }
  body { margin: 0; }
  .chat { max-width: 720px; margin: 0 auto; padding: 32px; }
  h1 { margin: 0 0 6px; }
  p { color: #8fa3c4; }
  .card { background: #11182b; border: 1px solid #26324a; border-radius: 16px; padding: 20px; margin-top: 20px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  li { display: grid; grid-template-columns: auto 1fr; gap: 10px; padding: 10px 12px; border-radius: 10px; background: #0d1425; border: 1px solid #26324a; }
  strong { color: #9fb7ff; font-weight: 600; }
  span { overflow-wrap: anywhere; }
`;

export default createArtifact(ChatApi, (client, root) => {
  const history = createMemo(() => query(() => client.api.History()));
  const live = createMemo<ReadonlyArray<ChatLine>>(
    () => collect(() => client.api.Messages(), { limit: 200 }),
    { loadingValue: [] },
  );
  const messages = () => {
    const byId = new Map<string, ChatLine>();
    for (const line of history() ?? []) byId.set(line.id, line);
    for (const line of live()) byId.set(line.id, line);
    return [...byId.values()].reverse();
  };

  return render(
    () => (
      <Loading fallback={<main class="chat"><p>Loading chat…</p></main>}>
        <main class="chat">
          <style>{style}</style>
          <header>
            <h1>Twitch chat</h1>
            <p>Live messages from the broadcaster's channel.</p>
          </header>
          <section class="card">
            <ul>
              <For each={messages()}>
                {(line) => (
                  <li>
                    <strong style={line.color.length > 0 ? { color: line.color } : undefined}>
                      {line.userName}
                    </strong>
                    <span>{line.text}</span>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </main>
      </Loading>
    ),
    root,
  );
});
