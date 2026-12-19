import { NextResponse } from "next/server";

// STUB: returns a valid shape so the deployment can be tested end to end.
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const docs = Array.isArray(body.documents)
      ? body.documents
      : Object.entries(body.documents ?? {}).map(([id, text]) => ({ id, text }));
    const firstId = String(docs[0]?.id ?? docs[0]?.doc_id ?? "D1");
    return NextResponse.json({ decision: "insufficient_info", evidence: [firstId] });
  } catch {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }
}