import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "ts-morph";
import {
	COMPLIANCE_BANNED_WORDS,
	scanTextForComplianceViolations,
	type ComplianceTermCategory,
} from "../services/chat/src/ai/compliance/compliance-lexicon";

/**
 * 行内源码注释豁免标记（仅存在于静态门禁脚本侧，结构性杜绝运行时词库引用）。
 * 强制语法：`compliance-allow: <封杀词1[,封杀词2]> | <人工复核理由（≥4字符）>`
 */
export const COMPLIANCE_INLINE_ALLOW_MARKER = "compliance-allow" as const;

const MIN_EXEMPT_REASON_LENGTH = 4;
const BANNED_WORD_SET = new Set(COMPLIANCE_BANNED_WORDS);
const ALLOW_DIRECTIVE_RE = /compliance-allow\s*:\s*([^|\r\n]+?)\s*\|\s*([^\r\n]+?)\s*$/;

export interface ComplianceCopyViolation {
	readonly file: string;
	readonly line: number;
	readonly column: number;
	readonly term: string;
	readonly category: ComplianceTermCategory;
	readonly reason: string;
	readonly snippet: string;
}

export interface ComplianceExemption {
	readonly file: string;
	readonly line: number;
	readonly terms: readonly string[];
	readonly reason: string;
}

export interface ComplianceScanSummary {
	readonly filesScanned: number;
	readonly missingPaths: readonly string[];
	readonly violations: ComplianceCopyViolation[];
	readonly exemptions: readonly ComplianceExemption[];
}

export interface ComplianceCliOptions {
	readonly paths?: string[];
	readonly stdin: boolean;
	readonly stdinFilename: string;
	readonly argError?: string;
}

interface CommentSpan {
	readonly pos: number;
	readonly end: number;
	readonly text: string;
	/** 1-based */
	readonly startLine: number;
	/** 1-based */
	readonly endLine: number;
}

export const DEFAULT_SCAN_DIRS: readonly string[] = [
	"clients/chat-web/app",
	"clients/chat-web/components",
	"clients/chat-web/hooks",
	"clients/chat-web/lib",
	"services/chat/src",
];

const IGNORED_DIRS = new Set([
	"node_modules",
	".next",
	"dist",
	"build",
	"coverage",
	".turbo",
]);

const EXCLUDED_REL_FILES = new Set([
	"clients/chat-web/lib/api/schema.gen.ts",
	"services/chat/src/ai/compliance/compliance-lexicon.ts",
]);

const SOURCE_EXT_RE = /\.(ts|tsx)$/i;
const TEST_FILE_RE = /\.(spec|test)\.(ts|tsx)$/i;

function resolveScriptKind(relPath: string): ts.ScriptKind {
	return relPath.toLowerCase().endsWith(".tsx")
		? ts.ScriptKind.TSX
		: ts.ScriptKind.TS;
}

/**
 * 基于 TypeScript 编译器 AST + trivia API 精确提取全部注释区间（//、/* *\/、JSDoc、JSX {/* *\/}）。
 * 由真实语法分析器区分正则字面量、JSX 文本（含 http://...）、模板插值与注释，消除手工词法器失步。
 */
export function extractCommentSpans(
	source: string,
	relPath = "sample.tsx",
): CommentSpan[] {
	const sf = ts.createSourceFile(
		relPath,
		source,
		ts.ScriptTarget.Latest,
		false,
		resolveScriptKind(relPath),
	);
	const byPos = new Map<number, CommentSpan>();

	const recordRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
		if (!ranges) return;
		for (const range of ranges) {
			if (byPos.has(range.pos)) continue;
			const startLine = sf.getLineAndCharacterOfPosition(range.pos).line + 1;
			const endPos = Math.max(range.pos, range.end - 1);
			const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1;
			byPos.set(range.pos, {
				pos: range.pos,
				end: range.end,
				text: source.slice(range.pos, range.end),
				startLine,
				endLine,
			});
		}
	};

	const visit = (node: ts.Node): void => {
		recordRanges(ts.getLeadingCommentRanges(source, node.pos));
		recordRanges(ts.getTrailingCommentRanges(source, node.end));
		const children = node.getChildren(sf);
		for (const child of children) {
			visit(child);
		}
	};

	visit(sf);
	return [...byPos.values()].sort((a, b) => a.pos - b.pos);
}

/**
 * 将真实注释区间中的非换行字符替换为等长空格，保留原行列号供精准定位。
 */
export function stripCommentsPreservingPositions(
	source: string,
	relPath = "sample.tsx",
): string {
	return stripCommentsFromSpans(source, extractCommentSpans(source, relPath));
}

function stripLineCommentDelimiters(commentLine: string): string {
	return commentLine
		.replace(/^\s*\/\//, "")
		.replace(/^\s*\/\*/, "")
		.replace(/\*\/\s*$/, "")
		.replace(/^\s*\*\s?/, "")
		.trim();
}

function collectLineExemptions(
	spans: readonly CommentSpan[],
	file: string,
): Map<number, ComplianceExemption> {
	const byLine = new Map<number, ComplianceExemption>();

	for (const span of spans) {
		if (!span.text.includes(COMPLIANCE_INLINE_ALLOW_MARKER)) {
			continue;
		}
		const lines = span.text.split(/\r?\n/);
		for (let offset = 0; offset < lines.length; offset++) {
			const rawCommentLine = lines[offset] ?? "";
			if (!rawCommentLine.includes(COMPLIANCE_INLINE_ALLOW_MARKER)) {
				continue;
			}
			const cleaned = stripLineCommentDelimiters(rawCommentLine);
			const match = ALLOW_DIRECTIVE_RE.exec(cleaned);
			if (!match) {
				continue;
			}
			const terms = [
				...new Set(
					match[1]
						.split(/[,，]/)
						.map((item) => item.trim())
						.filter((item) => BANNED_WORD_SET.has(item)),
				),
			];
			const reason = match[2].trim();
			if (terms.length === 0 || reason.length < MIN_EXEMPT_REASON_LENGTH) {
				continue;
			}
			const lineNum = span.startLine + offset;
			const prev = byLine.get(lineNum);
			if (prev) {
				byLine.set(lineNum, {
					file,
					line: lineNum,
					terms: [...new Set([...prev.terms, ...terms])],
					reason: `${prev.reason}; ${reason}`,
				});
			} else {
				byLine.set(lineNum, {
					file,
					line: lineNum,
					terms,
					reason,
				});
			}
		}
	}

	return byLine;
}

function isIncludedSourceFile(relPath: string): boolean {
	const normalized = relPath.replace(/\\/g, "/");
	if (EXCLUDED_REL_FILES.has(normalized)) {
		return false;
	}
	if (!SOURCE_EXT_RE.test(normalized) || TEST_FILE_RE.test(normalized)) {
		return false;
	}
	return true;
}

export function scanSourceDetailed(
	content: string,
	relPath: string,
): {
	readonly violations: ComplianceCopyViolation[];
	readonly exemptions: ComplianceExemption[];
} {
	const normalizedPath = relPath.replace(/\\/g, "/");
	if (!isIncludedSourceFile(normalizedPath)) {
		return { violations: [], exemptions: [] };
	}

	const commentSpans = extractCommentSpans(content, normalizedPath);
	const strippedSource = stripCommentsFromSpans(content, commentSpans);
	const rawLines = content.split(/\r?\n/);
	const strippedLines = strippedSource.split(/\r?\n/);
	const exemptionsByLine = collectLineExemptions(commentSpans, normalizedPath);

	const violations: ComplianceCopyViolation[] = [];
	const usedExemptions: ComplianceExemption[] = [];

	for (let i = 0; i < strippedLines.length; i++) {
		const lineNumber = i + 1;
		const rawLine = rawLines[i] ?? "";
		const codeLine = strippedLines[i] ?? "";
		const matches = scanTextForComplianceViolations(codeLine);
		if (matches.length === 0) {
			continue;
		}

		const lineExemption = exemptionsByLine.get(lineNumber);
		const exemptedTerms = new Set(lineExemption?.terms ?? []);
		const matchedExemptTerms = new Set<string>();

		for (const match of matches) {
			if (exemptedTerms.has(match.term)) {
				matchedExemptTerms.add(match.term);
				continue;
			}
			violations.push({
				file: normalizedPath,
				line: lineNumber,
				column: match.column,
				term: match.term,
				category: match.category,
				reason: match.reason,
				snippet: rawLine.trim().slice(0, 120),
			});
		}

		if (lineExemption && matchedExemptTerms.size > 0) {
			usedExemptions.push({
				file: normalizedPath,
				line: lineNumber,
				terms: lineExemption.terms.filter((t) => matchedExemptTerms.has(t)),
				reason: lineExemption.reason,
			});
		}
	}

	return { violations, exemptions: usedExemptions };
}

function stripCommentsFromSpans(
	source: string,
	spans: readonly CommentSpan[],
): string {
	if (spans.length === 0) return source;
	const parts: string[] = [];
	let cursor = 0;
	for (const span of spans) {
		if (span.pos < cursor) continue;
		if (span.pos > cursor) parts.push(source.slice(cursor, span.pos));
		for (let i = span.pos; i < span.end; i++) {
			const ch = source[i];
			parts.push(ch === "\n" || ch === "\r" ? ch : " ");
		}
		cursor = span.end;
	}
	if (cursor < source.length) parts.push(source.slice(cursor));
	return parts.join("");
}

export function scanSourceText(
	content: string,
	relPath: string,
): ComplianceCopyViolation[] {
	return scanSourceDetailed(content, relPath).violations;
}

function walkSourceFiles(
	absPath: string,
	repoRoot: string,
	acc: string[],
): void {
	const st = statSync(absPath);
	if (st.isFile()) {
		const relPath = relative(repoRoot, absPath).replace(/\\/g, "/");
		if (isIncludedSourceFile(relPath)) {
			acc.push(absPath);
		}
		return;
	}
	if (!st.isDirectory()) {
		return;
	}
	const entries = readdirSync(absPath, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	for (const entry of entries) {
		if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) {
			continue;
		}
		walkSourceFiles(resolve(absPath, entry.name), repoRoot, acc);
	}
}

export function scanPaths(
	repoRoot: string,
	targetDirs: readonly string[] = DEFAULT_SCAN_DIRS,
): ComplianceScanSummary {
	const files: string[] = [];
	const missingPaths: string[] = [];
	for (const relTarget of targetDirs) {
		const abs = resolve(repoRoot, relTarget);
		if (!existsSync(abs)) {
			missingPaths.push(relTarget);
			continue;
		}
		walkSourceFiles(abs, repoRoot, files);
	}

	const uniqueSortedFiles = [...new Set(files)].sort();
	const violations: ComplianceCopyViolation[] = [];
	const exemptions: ComplianceExemption[] = [];

	for (const absFile of uniqueSortedFiles) {
		const relPath = relative(repoRoot, absFile).replace(/\\/g, "/");
		const content = readFileSync(absFile, "utf8");
		const detailed = scanSourceDetailed(content, relPath);
		violations.push(...detailed.violations);
		exemptions.push(...detailed.exemptions);
	}

	return {
		filesScanned: uniqueSortedFiles.length,
		missingPaths,
		violations,
		exemptions,
	};
}

export function parseCliArgs(argv: readonly string[]): ComplianceCliOptions {
	let paths: string[] | undefined;
	let stdin = false;
	let stdinFilename = "stdin.ts";
	let argError: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (token === "--stdin") {
			stdin = true;
		} else if (token === "--stdin-filename") {
			const next = argv[i + 1];
			if (!next || next.startsWith("--")) {
				argError = "--stdin-filename 缺少有效文件名参数";
				break;
			}
			stdinFilename = next;
			i++;
		} else if (token.startsWith("--stdin-filename=")) {
			const value = token.slice("--stdin-filename=".length).trim();
			if (!value) {
				argError = "--stdin-filename= 不能为空";
				break;
			}
			stdinFilename = value;
		} else if (token === "--paths") {
			const next = argv[i + 1];
			if (!next || next.startsWith("--")) {
				argError = "--paths 缺少目录或文件参数";
				break;
			}
			paths = next
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			if (paths.length === 0) {
				argError = "--paths 参数为空";
				break;
			}
			i++;
		} else if (token.startsWith("--paths=")) {
			paths = token
				.slice("--paths=".length)
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			if (paths.length === 0) {
				argError = "--paths= 参数为空";
				break;
			}
		}
	}

	return { paths, stdin, stdinFilename, ...(argError ? { argError } : {}) };
}

function logExemptions(exemptions: readonly ComplianceExemption[]): void {
	for (const ex of exemptions) {
		console.log(
			`  [exempt] ${ex.file}:${ex.line} [${ex.terms.join(", ")}] ${ex.reason}`,
		);
	}
}

export function runCheckComplianceCopy(
	argv: readonly string[],
	stdinText?: string,
	repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
): number {
	const opts = parseCliArgs(argv);
	if (opts.argError) {
		console.error(`❌ 合规文案门禁参数错误：${opts.argError}`);
		return 1;
	}

	if (opts.stdin) {
		const input = stdinText ?? readFileSync(0, "utf8");
		const { violations, exemptions } = scanSourceDetailed(
			input,
			opts.stdinFilename,
		);
		if (violations.length > 0) {
			console.error(
				`[check:compliance-copy] 发现 ${violations.length} 处合规封杀词违规（--stdin ${opts.stdinFilename}）：`,
			);
			for (const v of violations) {
				console.error(
					`  ${v.file}:${v.line}:${v.column} [${v.category}:${v.term}] ${v.snippet}`,
				);
			}
			return 1;
		}
		console.log(
			`✅ 合规文案门禁检查通过（--stdin ${opts.stdinFilename}，0 违规，具名豁免 ${exemptions.length} 条）`,
		);
		logExemptions(exemptions);
		return 0;
	}

	const summary = scanPaths(repoRoot, opts.paths ?? DEFAULT_SCAN_DIRS);
	if (summary.missingPaths.length > 0) {
		console.error(
			`❌ 合规文案门禁检查未通过：扫描目标不存在：${summary.missingPaths.join(", ")}`,
		);
		return 1;
	}
	if (summary.filesScanned === 0) {
		console.error(
			"❌ 合规文案门禁检查未通过：未匹配到任何可扫描源文件（filesScanned=0）。",
		);
		return 1;
	}
	if (summary.violations.length > 0) {
		console.error(
			`❌ 合规文案门禁检查未通过：扫描 ${summary.filesScanned} 个文件，发现 ${summary.violations.length} 处封杀词违规：`,
		);
		for (const v of summary.violations) {
			console.error(
				`  ${v.file}:${v.line}:${v.column} [${v.category}:${v.term}] ${v.snippet}`,
			);
		}
		console.error(
			"\n词源见 services/chat/src/ai/compliance/compliance-lexicon.ts；确属人工复核占位请在同行注释按「compliance-allow: <封杀词> | <理由>」具名登记。",
		);
		return 1;
	}

	console.log(
		`✅ 合规文案门禁检查通过（扫描 ${summary.filesScanned} 个文件，0 违规，具名豁免 ${summary.exemptions.length} 条）`,
	);
	logExemptions(summary.exemptions);
	return 0;
}

if (import.meta.main) {
	process.exitCode = runCheckComplianceCopy(process.argv.slice(2));
}
