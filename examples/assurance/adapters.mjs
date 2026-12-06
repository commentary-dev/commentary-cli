// Host-only adapter. Inject the installed SDK and its matching generated operation
// map; no credentials enter a workflow payload or a renderer message.
export function sdkCaller(client, operations) {
  return async (operationId, input, options = {}) => {
    const operation = operations.find((op) => op.operationId === operationId);
    if (!operation) throw new Error("Unsupported installed SDK capability.");
    const discovered = await client.reviews.capabilities({}, { signal: options.signal });
    if (!discovered.data.data.operations.includes(operationId))
      throw new Error("Current credential lacks this capability.");
    const response = await client[operation.group][operation.action](input, options);
    return { data: response.data.data, etag: response.etag };
  };
}

export function wireCaller({ transport, catalog, discover, invoke, validate }) {
  if (!["http", "mcp"].includes(transport) || typeof validate !== "function")
    throw new Error("Explicit wire transport and canonical validator required.");
  return async (operationId, input, options = {}) => {
    options.signal?.throwIfAborted();
    const op = catalog.operations.find((item) => item.operationId === operationId);
    const discovered = await discover({ signal: options.signal });
    if (
      !op ||
      op.status !== "implemented" ||
      op.humanOnly ||
      !discovered.operations.includes(operationId)
    )
      throw new Error("Current credential lacks this capability.");
    if (validate(op.inputSchema, input).length) throw new Error("Invalid canonical input.");
    if ((op.ifMatch && !options.etag) || (op.idempotencyKey && !options.idempotencyKey))
      throw new Error("Exact conditional retry controls required.");
    let response;
    if (transport === "mcp")
      response = await invoke(
        {
          name: op.family,
          arguments: {
            action: op.action,
            input,
            etag: options.etag,
            idempotencyKey: options.idempotencyKey,
          },
        },
        options,
      );
    else {
      const params = new Set();
      const url = op.path.replace(/\{(\w+)\}/g, (_, name) => {
        params.add(name);
        return encodeURIComponent(input[name]);
      });
      const body = Object.fromEntries(Object.entries(input).filter(([name]) => !params.has(name)));
      response = await invoke(
        {
          method: op.method,
          url,
          ...(op.method === "GET" ? { query: body } : { body }),
          headers: {
            ...(options.etag ? { "If-Match": options.etag } : {}),
            ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
          },
        },
        options,
      );
    }
    if (validate(op.outputSchema, { data: response.data }).length)
      throw new Error("Invalid canonical response.");
    return response;
  };
}
