import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { parse, stringify } from 'yaml'
import { annotate, defaultAnnotators } from './annotate';
import { getManifest, getModuleMetadata } from './metadata';

// Define our MCP agent with tools
export class MyMCP extends McpAgent {
	server = new McpServer({
		name: "OpenCRAVAT",
		version: "1.0.0",
		description: "Access OpenCRAVAT for genomic variant annotation. Query clinical significance, population frequencies, functional predictions, and more from 100+ annotation sources. Supports variants by chromosome position, rsID, or ClinGen Allele ID.",
	});

	async init() {
		const annotations = {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		};

		this.server.tool(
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

		this.server.tool(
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

		this.server.tool(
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

		this.server.tool(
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

		this.server.tool(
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

		this.server.tool(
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

		this.server.tool(
			"protein_variant_to_genomic_hgvs",
			"Provide a protein-level missense notation variant (eg BRAF V600E) and get genomic HGVS changes that could cause it. Uses Ensembl VEP Variant Recoder.",
			{
				gene: z.string(),
				proteinChange: z.string(),
			},
			annotations,
			async ({ gene, proteinChange, }) => {
				const aaMap: Record<string, string> = {
					A: 'Ala', R: 'Arg', N: 'Asn', D: 'Asp', C: 'Cys',
					Q: 'Gln', E: 'Glu', G: 'Gly', H: 'His', I: 'Ile',
					L: 'Leu', K: 'Lys', M: 'Met', F: 'Phe', P: 'Pro',
					S: 'Ser', T: 'Thr', W: 'Trp', Y: 'Tyr', V: 'Val',
					'*': 'Ter',
				};
				const refAA = proteinChange[0];
				const altAA = proteinChange[proteinChange.length - 1];
				const position = parseInt(proteinChange.slice(1, -1));
				const refThree = aaMap[refAA] ?? refAA;
				const altThree = aaMap[altAA] ?? altAA;
				const hgvsProtein = `${gene}:p.${refThree}${position}${altThree}`;
				const vepURL = new URL(`https://rest.ensembl.org/variant_recoder/human/${encodeURIComponent(hgvsProtein)}`);
				vepURL.searchParams.set('content-type', 'application/json');
				const response = await fetch(vepURL.toString());
				const data = await response.json() as Record<string, unknown>[];
				const genomicHGVS: string[] = [];
				for (const item of data) {
					for (const [key, value] of Object.entries(item)) {
						if (key === 'input') continue;
						if (typeof value === 'object' && value !== null && 'hgvsg' in value) {
							const allele = value as { hgvsg?: string[] };
							if (Array.isArray(allele.hgvsg)) {
								genomicHGVS.push(...allele.hgvsg);
							}
						}
					}
				}
				const out = {
					submitted: {
						gene,
						position,
						refAA,
						altAA,
						hgvsProtein,
					},
					genomicHGVS,
					vepURL: decodeURIComponent(vepURL.toString()),
				};
				return { content: [{ type: "text", text: JSON.stringify(out, null, 2)}]};
			}
		)
	}
}

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url);

		if (url.pathname === "/sse" || url.pathname === "/sse/message") {
			return MyMCP.serveSSE("/sse").fetch(request, env, ctx);
		}

		if (url.pathname === "/mcp") {
			return MyMCP.serve("/mcp").fetch(request, env, ctx);
		}

		return new Response("Not found", { status: 404 });
	},
};
