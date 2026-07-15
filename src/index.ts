import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { parse, stringify } from 'yaml'
import { annotate, defaultAnnotators } from './annotate';
import { getManifest, getModuleMetadata } from './metadata';

const ENSEMBL_REST = 'https://rest.ensembl.org';

/**
 * Total wall-clock budget for all Ensembl calls in one tool invocation, shared across the gene
 * lookup and the recoder call. Ensembl cold responses run 10-25s each and warm ones under a second,
 * so a single budget spends the time where it is needed instead of capping each call separately.
 * Kept under the 60s timeout that MCP clients typically use.
 */
const ENSEMBL_BUDGET_MS = 55_000;

/**
 * Ensembl intermittently fails a request with a 5xx and an HTML error page ("There was a technical
 * error"), then serves the identical URL successfully moments later. These failures come back in
 * well under a second, so retrying is cheap next to the budget above.
 *
 * Retries are driven by the remaining budget rather than a fixed attempt count: the 5xx bursts can
 * run for tens of seconds, and a small fixed count burns through in a few seconds and gives up while
 * most of the budget is still unspent. Keep trying until there is no longer time for an attempt to
 * plausibly succeed. The attempt cap is only a backstop against hammering a sick server.
 */
const ENSEMBL_RETRY_BASE_MS = 400;
const ENSEMBL_RETRY_MAX_BACKOFF_MS = 4_000;
const ENSEMBL_MAX_ATTEMPTS = 12;

/** Don't start another attempt unless this much budget remains; cold responses take 10-30s. */
const ENSEMBL_MIN_ATTEMPT_MS = 8_000;

/** Ensembl results here are immutable, so cache them for the life of the isolate. */
const geneProteinCache = new Map<string, { proteinId: string; transcriptId: string }>();
const recoderCache = new Map<string, string[]>();

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A response Ensembl will keep rejecting, such as an unknown gene symbol. Never worth retrying. */
class EnsemblClientError extends Error {}

const AA_ONE_TO_THREE: Record<string, string> = {
	A: 'Ala', R: 'Arg', N: 'Asn', D: 'Asp', C: 'Cys',
	Q: 'Gln', E: 'Glu', G: 'Gly', H: 'His', I: 'Ile',
	L: 'Leu', K: 'Lys', M: 'Met', F: 'Phe', P: 'Pro',
	S: 'Ser', T: 'Thr', W: 'Trp', Y: 'Tyr', V: 'Val',
	'*': 'Ter', X: 'Ter',
};

const AA_THREE = new Set(Object.values(AA_ONE_TO_THREE));

/** Normalize a one- or three-letter amino acid code to Ensembl's three-letter form. */
function toThreeLetter(aa: string): string {
	if (aa.length === 1) {
		const three = AA_ONE_TO_THREE[aa.toUpperCase()];
		if (!three) throw new Error(`Unrecognized amino acid code "${aa}"`);
		return three;
	}
	const three = aa[0].toUpperCase() + aa.slice(1).toLowerCase();
	if (!AA_THREE.has(three)) throw new Error(`Unrecognized amino acid code "${aa}"`);
	return three;
}

/** Parse a missense change such as "V600E", "p.V600E", or "Val600Glu". */
function parseProteinChange(raw: string): { refThree: string; altThree: string; position: number } {
	const cleaned = raw.trim().replace(/^p\./i, '');
	const match = /^([A-Za-z]{1,3})(\d+)([A-Za-z*]{1,3})$/.exec(cleaned);
	if (!match) {
		throw new Error(
			`Could not parse protein change "${raw}". Expected a missense notation such as "V600E" or "Val600Glu".`
		);
	}
	return {
		refThree: toThreeLetter(match[1]),
		position: parseInt(match[2], 10),
		altThree: toThreeLetter(match[3]),
	};
}

async function ensemblFetch(path: string, params: Record<string, string>, deadline: number): Promise<unknown> {
	const url = new URL(path, ENSEMBL_REST);
	url.searchParams.set('content-type', 'application/json');
	for (const [key, value] of Object.entries(params)) {
		url.searchParams.set(key, value);
	}
	let lastError: Error | undefined;
	let attempts = 0;

	for (let attempt = 1; attempt <= ENSEMBL_MAX_ATTEMPTS; attempt++) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		attempts = attempt;

		try {
			const response = await fetch(url.toString(), { signal: AbortSignal.timeout(remaining) });
			if (response.ok) return await response.json();

			// 4xx means the request itself is wrong (unknown gene, malformed HGVS). Retrying cannot help.
			if (response.status < 500) {
				const body = (await response.text()).slice(0, 200);
				throw new EnsemblClientError(`Ensembl REST returned ${response.status} for ${path}: ${body}`);
			}
			lastError = new Error(`Ensembl REST returned ${response.status} for ${path}`);
		} catch (error) {
			if (error instanceof EnsemblClientError) throw error;
			if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
				// The abort signal spans the whole remaining budget, so a timeout leaves nothing to retry with.
				throw new Error(`Ensembl REST did not respond within ${Math.round(remaining / 1000)}s (${path}).`);
			}
			lastError = error instanceof Error ? error : new Error(String(error));
		}

		const backoff =
			Math.min(ENSEMBL_RETRY_BASE_MS * 2 ** (attempt - 1), ENSEMBL_RETRY_MAX_BACKOFF_MS) +
			Math.floor(Math.random() * 200);
		// Stop once a further attempt could not finish inside the budget anyway.
		if (deadline - Date.now() <= backoff + ENSEMBL_MIN_ATTEMPT_MS) break;
		await sleep(backoff);
	}

	throw new Error(
		`Ensembl REST failed after ${attempts} attempt(s) (${path}): ${lastError?.message ?? 'out of time'}`
	);
}

/**
 * Resolve a gene symbol to its canonical Ensembl protein accession.
 *
 * Variant Recoder accepts a gene symbol directly, but then expands the protein change across every
 * transcript of the gene (35 for BRAF). That query takes so long that Ensembl itself returns a 504
 * after ~300s, so a gene symbol can never resolve. Pinning to a single protein accession brings the
 * recoder call down to 10-25s cold and under a second once Ensembl has it cached.
 */
async function canonicalProteinId(gene: string, deadline: number): Promise<{ proteinId: string; transcriptId: string }> {
	const key = gene.toUpperCase();
	const cached = geneProteinCache.get(key);
	if (cached) return cached;

	const data = (await ensemblFetch(
		`/lookup/symbol/homo_sapiens/${encodeURIComponent(gene)}`,
		{ expand: '1' },
		deadline
	)) as { Transcript?: { id: string; is_canonical?: number; Translation?: { id: string } }[] };
	const transcripts = data.Transcript ?? [];
	const coding = transcripts.filter(transcript => transcript.Translation);
	const chosen = coding.find(transcript => transcript.is_canonical) ?? coding[0];
	if (!chosen?.Translation) {
		throw new Error(`No protein-coding transcript found for gene "${gene}".`);
	}
	const resolved = { proteinId: chosen.Translation.id, transcriptId: chosen.id };
	geneProteinCache.set(key, resolved);
	return resolved;
}

// Build a fresh, fully-configured MCP server. The server holds no per-session state, so we can
// create one per request and let it be garbage collected afterwards.
function createServer(): McpServer {
	const server = new McpServer({
		name: "OpenCRAVAT",
		version: "1.0.0",
		description: "Access OpenCRAVAT for genomic variant annotation. Query clinical significance, population frequencies, functional predictions, and more from 100+ annotation sources. Supports variants by chromosome position, rsID, or ClinGen Allele ID.",
	});

	{
		const annotations = {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		};

		server.tool(
			"list_annotators",
			"List metadata about the OpenCRAVAT annotators that will be run.",
			{},
			annotations,
			async ({ }) => {
				const manifest = await getManifest();
				console.log(manifest);
				const out = {};
				for (let moduleName in manifest) {
					let ocModule = manifest[moduleName];
					if (ocModule.type === 'annotator' && defaultAnnotators.includes(moduleName)) {
						out[moduleName] = {
							title: ocModule.title,
							description: ocModule.description,
							version: ocModule.latest_version,
							tags: ocModule.tags,
							dataSourceVersion: ocModule.datasource,
						}
					}
				}
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		);

		server.tool(
			"get_fields",
			"Get the fields returned for annotators including data type, name, human readable title, and description (if available)",
			{
				annotators: z.array(z.string()),
			},
			annotations,
			async ({ annotators, }) => {
				const manifest = await getManifest();
				const out = {};
				for (let annotator of annotators) {
					const latestVersion = manifest[annotator].latest_version;
					const module = await getModuleMetadata(annotator, latestVersion);
					const columns = Object.fromEntries(
						module.output_columns.map(column => [
							column.name,
							{
								title: column.title,
								type: column.type,
								desc: column.desc ?? null,
							}
						])
					);
					out[annotator] = columns;
				}
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		);

		server.tool(
			"annotate_variant",
			"Annotate a genomic variant (chromosome, position, reference allele, alternate allele",
			{
				chromosome: z.string(),
				position: z.number(),
				referenceAllele: z.string(),
				alternateAllele: z.string(),
			},
			annotations,
			async ({ chromosome, position, referenceAllele, alternateAllele, }) => {
				const out = await annotate({
					variant: {
						chromosome: chromosome,
						position: position,
						referenceAllele: referenceAllele,
						alternateAllele: alternateAllele,
					}
				});
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		);

		server.tool(
			"annotate_rsid",
			"Annotate a dbSNP rsID",
			{
				rsid: z.string(),
			},
			annotations,
			async ({ rsid, }) => {
				const out = await annotate({
					rsid: rsid,
				});
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		);

		server.tool(
			"annotate_caid",
			"Annotate a ClinGen Allele Registry ID",
			{
				caid: z.string(),
			},
			annotations,
			async ({ caid, }) => {
				const out = await annotate({
					caid: caid,
				});
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		);

		server.tool(
			"annotate_hgvs",
			"Annotate an hgvs identifier. Accepts genomic (g.), coding (c.), and protein (p.) level HGVS.",
			{
				hgvs: z.string(),
			},
			annotations,
			async ({ hgvs, }) => {
				const out = await annotate({
					hgvs: hgvs,
				});
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		);

		server.tool(
			"protein_variant_to_genomic_hgvs",
			"Provide a protein-level missense notation variant (eg BRAF V600E) and get genomic HGVS changes that could cause it. Accepts one- or three-letter codes (V600E, Val600Glu). Resolves the change against the gene's canonical Ensembl transcript using the Ensembl Variant Recoder.",
			{
				gene: z.string(),
				proteinChange: z.string(),
			},
			annotations,
			async ({ gene, proteinChange, }) => {
				try {
					const deadline = Date.now() + ENSEMBL_BUDGET_MS;
					const { refThree, altThree, position } = parseProteinChange(proteinChange);
					const { proteinId, transcriptId } = await canonicalProteinId(gene, deadline);
					const hgvsProtein = `${proteinId}:p.${refThree}${position}${altThree}`;
					const recoderPath = `/variant_recoder/human/${encodeURIComponent(hgvsProtein)}`;

					let genomicHGVS = recoderCache.get(hgvsProtein);
					if (!genomicHGVS) {
						const data = (await ensemblFetch(recoderPath, { fields: 'hgvsg' }, deadline)) as Record<string, unknown>[];
						const found: string[] = [];
						for (const item of data) {
							for (const [key, value] of Object.entries(item)) {
								if (key === 'input' || key === 'warnings') continue;
								if (typeof value === 'object' && value !== null && 'hgvsg' in value) {
									const allele = value as { hgvsg?: string[] };
									if (Array.isArray(allele.hgvsg)) {
										found.push(...allele.hgvsg.filter(h => h.startsWith('NC')));
									}
								}
							}
						}
						genomicHGVS = [...new Set(found)];
						recoderCache.set(hgvsProtein, genomicHGVS);
					}
					const out = {
						submitted: {
							gene,
							position,
							refAA: refThree,
							altAA: altThree,
							hgvsProtein,
						},
						transcript: { ensemblTranscript: transcriptId, ensemblProtein: proteinId, canonical: true },
						genomicHGVS,
						vepURL: `${ENSEMBL_REST}${recoderPath}?content-type=application/json&fields=hgvsg`,
					};
					return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return {
						isError: true,
						content: [{ type: "text", text: `protein_variant_to_genomic_hgvs failed for ${gene} ${proteinChange}: ${message}` }],
					};
				}
			}
		)
	}

	return server;
}

/**
 * Minimal server transport for a single stateless request/response exchange. Cloudflare Workers
 * have no long-lived connection to attach a session to, so instead of the SDK's Node-based
 * Streamable HTTP transport we feed each inbound JSON-RPC message straight to a freshly connected
 * McpServer and collect whatever it sends back. One transport handles one HTTP request.
 */
class StatelessTransport implements Transport {
	onclose?: () => void;
	onerror?: (error: Error) => void;
	onmessage?: (message: JSONRPCMessage) => void;

	readonly responses: JSONRPCMessage[] = [];
	private expected = 0;
	private settle: () => void = () => {};
	private readonly done = new Promise<void>((resolve) => {
		this.settle = resolve;
	});

	async start(): Promise<void> {}

	async send(message: JSONRPCMessage): Promise<void> {
		this.responses.push(message);
		if (this.responses.length >= this.expected) this.settle();
	}

	async close(): Promise<void> {
		this.onclose?.();
	}

	/** Wait until the server has produced one response per inbound request. */
	async collect(expected: number): Promise<JSONRPCMessage[]> {
		this.expected = expected;
		if (expected === 0) this.settle();
		await this.done;
		return this.responses;
	}
}

/** True for JSON-RPC requests (which expect a response), false for notifications and responses. */
function isRequest(message: JSONRPCMessage): boolean {
	return "method" in message && "id" in message && message.id !== undefined && message.id !== null;
}

function jsonRpcError(id: string | number | null, code: number, message: string): Response {
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

async function handleMcp(request: Request): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed", {
			status: 405,
			headers: { allow: "POST" },
		});
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return jsonRpcError(null, -32700, "Parse error");
	}

	const messages = (Array.isArray(body) ? body : [body]) as JSONRPCMessage[];
	const requestCount = messages.filter(isRequest).length;

	const server = createServer();
	const transport = new StatelessTransport();
	await server.connect(transport);
	try {
		for (const message of messages) {
			transport.onmessage?.(message);
		}
		const responses = await transport.collect(requestCount);

		// Notifications only (e.g. notifications/initialized): nothing to return.
		if (responses.length === 0) {
			return new Response(null, { status: 202 });
		}

		const payload = Array.isArray(body) ? responses : responses[0];
		return new Response(JSON.stringify(payload), {
			headers: { "content-type": "application/json" },
		});
	} finally {
		await server.close();
	}
}

export default {
	fetch(request: Request): Promise<Response> | Response {
		const url = new URL(request.url);

		if (url.pathname === "/mcp") {
			return handleMcp(request);
		}

		return new Response("Not found", { status: 404 });
	},
};
