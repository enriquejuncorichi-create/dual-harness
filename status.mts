// Only label models that the launcher can select. Never print arbitrary terminal input.
type State = {
  model?: { id?: string; display_name?: string };
  context_window?: { used_percentage?: number };
  cost?: { total_cost_usd?: number };
};
export function render(state: State, initial: string) {
  const id = state.model?.id;
  const model =
    id && /^gpt-[\w.-]+$/.test(id)
      ? id
      : /^gpt-[\w.-]+$/.test(initial)
        ? initial
        : "GPT";
  const percent = state.context_window?.used_percentage;
  const usage =
    typeof percent === "number" && Number.isFinite(percent)
      ? "  ·  context " + Math.round(Math.max(0, Math.min(100, percent))) + "%"
      : "";
  return "ChatGPT plan  ·  " + model + usage;
}
if (import.meta.main) {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  console.log(render(JSON.parse(input), process.argv[2] ?? ""));
}
