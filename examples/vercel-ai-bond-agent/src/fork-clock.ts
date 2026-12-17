export async function advanceForkClock(
  sellerUrl: string,
  deal: string,
): Promise<void> {
  const res = await fetch(`${sellerUrl.replace(/\/$/, "")}/fork/advance`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deal }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST /fork/advance failed (${res.status}): ${text}`);
  }
}
