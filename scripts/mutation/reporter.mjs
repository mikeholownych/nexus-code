// Emit only structured test results. Test stdout and stderr never become evidence.
export default async function* reporter(source) {
  const events = [];
  for await (const { type, data } of source) {
    if (type === "test:pass") events.push({ type: "pass", name: data.name, skip: Boolean(data.skip || data.todo) });
    if (type === "test:fail") {
      const error = data.details?.error;
      const cause = error?.cause ?? error;
      events.push({ type: "fail", name: data.name, code: cause?.code ?? cause?.name ?? "unknown",
        message: typeof cause?.message === "string" ? cause.message.slice(0, 1024) : "" });
    }
  }
  yield JSON.stringify({ events }) + "\n";
}
