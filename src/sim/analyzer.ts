export type Finding = { level: 'info' | 'warn' | 'bad'; message: string; line?: number };
export type CodeAnalysis = {
  language: 'ts' | 'go' | 'python' | 'java' | 'php' | 'ruby' | 'csharp' | 'rust' | 'unknown';
  cpuMs: number;
  dbCalls: number;
  cacheCalls: number;
  httpCalls: number;
  publishes: number;
  waitMs: number;
  blockMs: number;        // a blocking wait inside async code (time.sleep in async def): holds the event loop
  cryptoMs: number;       // password hashing: native code, on a thread pool in Node/Bun
  syncOverAsync: boolean; // C# .Result / .Wait() on a Task
  pinned: boolean;        // Java synchronized around blocking I/O (pins virtual threads before JDK 24)
  handlers?: 'async' | 'threadpool' | 'blocking'; // Python: async def, plain def (thread pool), or sync I/O inside async def
  findings: Finding[];
};

type Literal = { column: number; value: string; regex: boolean };
type SourceLine = { text: string; literals: Literal[] };
type Language = CodeAnalysis['language'];
type CallKind = 'dbCalls' | 'cacheCalls' | 'httpCalls' | 'publishes';
type Call = { column: number; kind: CallKind };

// Preserve columns while masking comments and literals, so syntax in a string
// cannot create a spurious loop or method call. Keep literals for SQL and regex checks.
function sourceLines(lines: string[]): SourceLine[] {
  let blockComment = false;
  let quote = '';
  let literal: Literal | undefined;
  return lines.map(raw => {
    if (!blockComment && !quote && !/['"`/#]/.test(raw)) return { text: raw, literals: [] };
    const literals: Literal[] = [];
    let text = '';
    let i = 0;
    let failedRegex = false;
    while (i < raw.length) {
      const start = i;
      if (blockComment) {
        const end = raw.indexOf('*/', i);
        i = end === -1 ? raw.length : end + 2;
        blockComment = end === -1;
        text += ' '.repeat(i - start);
      } else if (quote && literal) {
        while (i < raw.length && !raw.startsWith(quote, i)) {
          i += raw[i] === '\\' && i + 1 < raw.length ? 2 : 1;
        }
        literal.value += raw.slice(start, i);
        if (i < raw.length) {
          i += quote.length;
          quote = '';
          literal = undefined;
        }
        text += ' '.repeat(i - start);
      } else if (raw.startsWith('//', i) || (raw[i] === '#' && raw[i + 1] !== '[')) {
        text += ' '.repeat(raw.length - i);
        break;
      } else if (raw.startsWith('/*', i)) {
        blockComment = true;
        i += 2;
        text += '  ';
      } else if (raw[i] === '"' || raw[i] === "'" || raw[i] === '`') {
        quote = raw[i] !== '`' && raw.startsWith(raw[i].repeat(3), i) ? raw[i].repeat(3) : raw[i];
        literal = { column: i, value: '', regex: false };
        literals.push(literal);
        i += quote.length;
        text += ' '.repeat(quote.length);
      } else if (raw[i] === '/' && !failedRegex && /(?:^|[=(,:;!~?]|\breturn)\s*$/.test(text.slice(-128))) {
        // Regex literals can include escaped slashes and character classes.
        let end = i + 1;
        let inClass = false;
        for (; end < raw.length; end++) {
          if (raw[end] === '\\') end++;
          else if (raw[end] === '[') inClass = true;
          else if (raw[end] === ']') inClass = false;
          else if (raw[end] === '/' && !inClass) break;
        }
        if (end < raw.length) {
          literals.push({ column: i, value: raw.slice(i + 1, end), regex: true });
          i = end + 1;
          text += ' '.repeat(i - start);
        } else {
          // A missing closing slash may be division or incomplete pasted code.
          failedRegex = true;
          text += raw[i++];
        }
      } else {
        text += raw[i++];
      }
    }
    if (quote.length === 1 && quote !== '`') {
      quote = '';
      literal = undefined;
    } else if (literal) {
      literal.value += '\n';
    }
    return { text, literals };
  });
}

function detectLanguage(text: string): Language {
  if (/<\?php|\$\w+\s*->|\b(?:DB|Redis|Http)::/.test(text)) return 'php';
  if (/\[\s*Http(?:Get|Post|Put|Delete|Patch)\b|\b(?:public\s+)?async\s+(?:Task|ValueTask)\b|\busing\s+System\b|\bnamespace\s+[\w.]+\s*[;{]|\bI?ActionResult\b|\bTask<\w/.test(text)) return 'csharp';
  if (/\bfn\s+\w+\s*\(|\blet\s+mut\b|\.await\b|\b(?:sqlx|reqwest|tokio)::/.test(text)) return 'rust';
  if (/\bActiveRecord\b|\.(?:each|map)\s+do\b/.test(text) || (/\bdef\b/.test(text) && /(?:^|;)\s*end\b/m.test(text))) return 'ruby';
  if (/\bdef\s+\w+\s*\(|\bself\.|\bfrom\s+[\w.]+\s+import\b|\bFastAPI\b/.test(text)) return 'python';
  if (/\bfunc\b\s*(?:\(|\w)|:=|\bpackage\s+main\b|\btime\.Sleep\s*\(|\bdb\.Query(?:Row)?\s*\(/.test(text)) return 'go';
  if (/@(?:Get|Post|Put|Delete|Request|Patch)Mapping\b|\bpublic\s+class\b|\b(?:RestTemplate|JdbcTemplate|JpaRepository)\b|\bThread\.sleep\s*\(|\bsynchronized\b|\bjdbcTemplate\./.test(text)) return 'java';
  if (/\b\w+::(?:where|find|all|create)\s*\(|\$\w+\s*->/.test(text)) return 'php';
  if (/\b(?:async|await|const|let|var|function)\b|=>|@(?:Get|Post|Put|Delete|Controller)\b|\b(?:require|fetch|setTimeout|readFileSync|execSync)\s*\(|\b(?:prisma\.|axios\.|fs\.\w+Sync\s*\()/.test(text)) return 'ts';
  return 'unknown';
}

// Scan qualified names once, then classify the call using its receiver and
// method. Matching a name even when it is followed by something other than a
// call keeps long, incomplete property chains linear to scan.
const callNames = /[A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)*/g;

function callKind(path: string, chained: boolean, language: Language): CallKind | undefined {
  const parts = path.split(/\.|::|->/);
  const method = parts.pop()!;
  const name = method.toLowerCase();
  const receiver = parts.at(-1) ?? '';
  const owner = receiver.toLowerCase();
  const qualified = parts.length > 0 || chained;
  if (parts.some(part => /^(?:redis|memcached)\w*$|^(?:rdb|cacheManager)$/i.test(part)) ||
      (owner === 'cache' && /^(?:get|set|put|add|del|delete|remove|has|exists|remember|increment|decrement|mget|mset|incr|decr|expire|clear)$/.test(name))) return 'cacheCalls';
  if (/^(?:fetch|got|ky|axios)$/.test(name) ||
      parts.some(part => /^(?:axios|got|ky|requests|httpx|restTemplate|webClient|httpClient|reqwest)$/i.test(part)) ||
      path.startsWith('Net::HTTP::') || path.startsWith('Net::HTTP.') || path.startsWith('Http::') ||
      (owner === 'http' && /^(?:get|post|postform|head|do|request|put|delete)$/.test(name)) ||
      ((owner === 'client' || /grpc|stub/.test(owner)) && /^(?:do|call|invoke|getasync|postasync|putasync|deleteasync|sendasync)$/.test(name))) return 'httpCalls';
  if ((owner.includes('producer') && /^(?:send|produce|publish)$/.test(name)) ||
      (/channel|^nats|^nc$|connection/.test(owner) && /^(?:publish|basic_publish|basicpublish)$/.test(name)) ||
      (/queue$/.test(owner) && name === 'add') ||
      (owner.includes('sqs') && /^(?:send|sendmessage|send_message|sendmessageasync)$/.test(name)) ||
      /^(?:sendmessage|basic_publish)$/.test(name)) return 'publishes';
  if ((!qualified && /^(?:prisma|sequelize|knex|mongoose|jdbctemplate)$/.test(name)) ||
      parts.some(part => /^(?:prisma|sequelize|knex|mongoose|jdbcTemplate)$/i.test(part)) ||
      (qualified && name === 'query') ||
      (/^(?:db|tx|conn|pool|connection)$/.test(owner) && /^(?:query(?:row)?(?:context)?|exec(?:context)?|execute|executequery|executeupdate)$/.test(name)) ||
      (/^(?:cursor|session|connection)$/.test(owner) && /^(?:execute|executemany|query|scalar|scalars)$/.test(name)) ||
      (/(?:repository|repo)$/.test(owner) && /^(?:find|save|insert|update|delete|remove|count|exists|create|get)/.test(name)) ||
      (/^[A-Z]/.test(receiver) && /^(?:find(?:one|byid|oneandupdate|byidandupdate|oneanddelete|byidanddelete|all|many)?|create|insertmany|updateone|updatemany|deleteone|deletemany|countdocuments|aggregate)$/.test(name)) ||
      (language === 'go' && qualified && /^(?:Find|First|Take|Create|Save|Updates|Delete|Count|Raw)$/.test(method)) ||
      (path.includes('::') && (receiver === 'DB' || (/^[A-Z]/.test(receiver) && /^(?:where|find|all|create|first|select|insert|update|delete|query|with|paginate|count)/.test(name)))) ||
      (language === 'ruby' && qualified && /^(?:where|find\w*|create|save|update|destroy|pluck)$/.test(name)) ||
      (language === 'csharp' && parts.some(part => /(?:context|^_?db)$/i.test(part)) && /^(?:Where|Find|First|Single|ToList|Count|Any|Add|Remove|SaveChanges)/.test(method)) ||
      (owner === 'sqlx' && /^(?:query|query_as|query_scalar|query_as_unchecked)$/.test(name))) return 'dbCalls';
}

function callsOnLine(text: string, language: Language): Map<number, Call> {
  const calls = new Map<number, Call>();
  if (!text.includes('(')) return calls;
  callNames.lastIndex = 0;
  for (let match = callNames.exec(text); match; match = callNames.exec(text)) {
    let column = callNames.lastIndex;
    if (text[column] === '!') column++;
    while (column < text.length && /\s/.test(text[column])) column++;
    if (text[column] !== '(') continue;
    const kind = callKind(match[0], text[match.index - 1] === '.', language);
    if (kind) calls.set(column, { column, kind });
  }
  return calls;
}

const passwordWork = /\b(?:bcrypt(?:js)?|argon2(?:id|i|d)?|scrypt|pbkdf2)(?:Sync|_hmac|(?:\.|::|->)(?:hash\w*|compare\w*|checkpw|verify\w*|GenerateFromPassword|PasswordHasher|derive\w*|key)|::Password\.(?:create|new)|\.Net\.BCrypt\.(?:HashPassword|Verify))?\s*\(|\bpassword_(?:hash|verify)\s*\(/gi;
const jsonWork = /\b(?:JSON\.(?:parse|stringify)|json\.(?:Marshal\w*|Unmarshal\w*|dumps|loads)|(?:ObjectMapper|objectMapper)\s*(?:\.\w+)?|JsonSerializer\.(?:Serialize|Deserialize)\w*|serde_json::(?:to_string|from_str))\s*\(/g;
const hashWork = /\b(?:sha256|md5|createHash)(?:(?:\.|::)\w+)?\s*\(/gi;
const regexWork = /\b(?:RegExp|Regex(?:(?:\.|::)\w+)?|Pattern\.compile|regexp\.\w+|re\.(?:compile|match|search|fullmatch|findall|finditer|sub|split)|preg_match\w*)\s*\(|\.(?:match|matchAll|matches|test)\s*\(/g;
const sortWork = /\b(?:sort(?:ed|By|ByDescending|Descending)?|sort\.\w+|OrderBy\w*)\s*\(/gi;
const heavyWork = /\b(?:image|images|pdf|sharp|canvas|puppeteer|pdfkit|imagick|createCanvas|loadImage|PDFDocument)(?:(?:\.|::|->)\w+)*\s*\(/gi;
const templateWork = /\b(?:render(?:_template|_to_string)?|view|Blade(?:::|\.)\w+|ERB(?:\.\w+)?)\s*\(/gi;
const syncWork = /\b(?:readFileSync|writeFileSync|appendFileSync|execSync|execFileSync|spawnSync|fs\.\w+Sync)\s*\(/g;
const waits = /\b(?:time\.Sleep|time\.sleep|asyncio\.sleep|Thread\.sleep|Thread\.Sleep|Task\.Delay|setTimeout|usleep|sleep)\s*\(/g;
const waitNumber = '(\\d[\\d_]*(?:\\.\\d+)?|\\.\\d+)';
const waitUnit = '(time\\.(?:Nanosecond|Microsecond|Millisecond|Second|Minute)|milliseconds?|ms|seconds?|secs?|s|us|ns|m)';
const waitWithUnit = new RegExp(`^${waitNumber}\\s*(?:\\*\\s*)?${waitUnit}\\b\\s*(?=[,)])`, 'i');
const waitUnitFirst = new RegExp(`^${waitUnit}\\s*\\*\\s*${waitNumber}\\s*(?=[,)])`, 'i');
const waitUnitOnly = new RegExp(`^${waitUnit}\\s*(?=[,)])`, 'i');
const waitPlain = new RegExp(`^${waitNumber}\\s*(?=[,)])`);

function countMatches(pattern: RegExp, text: string): number {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text)) count++;
  return count;
}

function nestedQuantifier(value: string): boolean {
  // Inspect one non-nested group at a time. The two scans avoid ambiguous,
  // overlapping repetitions on hostile or malformed patterns.
  const groups = /\([^()]*\)\s*(?:[+*]|\{\d+(?:,\d*)?\})/g;
  for (const match of value.matchAll(groups)) {
    if (/(?:[+*]|\{\d+(?:,\d*)?\})/.test(match[0].slice(1, match[0].lastIndexOf(')')))) return true;
  }
  return false;
}

function waitDuration(text: string, start: number, name: string, language: Language): number {
  // Look ahead a bounded distance for literal arguments. setTimeout's delay
  // follows the callback, which may itself contain parentheses and commas.
  let argument = start;
  if (name === 'setTimeout') {
    let depth = 0;
    for (; argument < Math.min(text.length, start + 512); argument++) {
      const ch = text[argument];
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === ',' && depth === 0) break;
      if (depth < 0) return 100;
    }
    argument++;
  }
  const value = text.slice(argument, argument + 128).trimStart();
  const direct = waitWithUnit.exec(value);
  const reverse = waitUnitFirst.exec(value);
  const loneUnit = value.startsWith('time.') ? waitUnitOnly.exec(value) : null;
  const plain = waitPlain.exec(value);
  const read = (raw: string) => Number(raw.replaceAll('_', ''));
  if (direct || reverse || loneUnit) {
    const amount = direct ? read(direct[1]) : reverse ? read(reverse[2]) : 1;
    const units = (direct ? direct[2] : reverse ? reverse[1] : loneUnit![1]).toLowerCase();
    if (/^(?:time\.)?(?:nanosecond|ns)/.test(units)) return amount / 1_000_000;
    if (/^(?:time\.)?(?:microsecond|us)/.test(units)) return amount / 1_000;
    if (/^(?:time\.)?(?:millisecond|ms)/.test(units)) return amount;
    if (units === 'm' || units === 'time.minute') return amount * 60_000;
    return amount * 1_000;
  }
  if (!plain) return 100;
  const amount = read(plain[1]);
  if (name === 'time.Sleep') return amount / 1_000_000;
  if (name === 'usleep') return amount / 1_000;
  if (name === 'time.sleep' || name === 'asyncio.sleep' || (name === 'sleep' && ['python', 'ruby', 'php'].includes(language))) return amount * 1_000;
  return amount;
}

const kindNames: Record<CallKind, string> = {
  dbCalls: 'DB', cacheCalls: 'cache', httpCalls: 'HTTP', publishes: 'publish',
};

type Frame = { close: string; loop: boolean; forLoop: boolean; header?: PendingLoop; db?: boolean; sync?: boolean };
type PendingLoop = { line: number; forLoop: boolean; stage: 'header' | 'brace' | 'body' | 'iterator'; depth: number };

export function analyzeCode(code: string, cpuSpeed = 1, loopFactor = 10): CodeAnalysis {
  const rawLines = (typeof code === 'string' ? code : '').split(/\r\n?|\n/);
  const lines = sourceLines(rawLines);
  const language = detectLanguage(lines.map(line => line.text).join('\n'));
  const result: CodeAnalysis = { language, cpuMs: 0, dbCalls: 0, cacheCalls: 0, httpCalls: 0, publishes: 0, waitMs: 0, blockMs: 0, cryptoMs: 0, syncOverAsync: false, pinned: false, findings: [] };
  // sync clients (requests, psycopg2, boto3) wait for the whole round trip without yielding to the loop
  const syncIO = /\b(?:requests|httpx)\.(?:get|post|put|patch|delete|head|request)\s*\(|\burllib\.request\.urlopen\s*\(|\bpsycopg2?\.connect\s*\(|\b(?:cursor|cur)\.execute\s*\(|\bboto3\.client\s*\(|\.(?:get_object|put_object|get_item|put_item|send_message)\s*\(/;
  // FastAPI/Starlette run a plain `def` route in a thread pool (anyio: 40 threads per process)
  const route = /^\s*@\w+\.(?:get|post|put|patch|delete|api_route)\s*\(/;
  // Python: is this line inside an `async def` (the nearest def above it with less indentation)?
  const indent = (i: number) => rawLines[i].length - rawLines[i].trimStart().length;
  const inAsyncDef = (i: number) => {
    let level = indent(i);
    for (let j = i - 1; j >= 0; j--) {
      if (!rawLines[j].trim() || indent(j) >= level) continue;
      const m = /^\s*(async\s+)?def\b/.exec(lines[j].text);
      if (m) return !!m[1];
      level = indent(j);
    }
    return false;
  };
  // which `sleep` a bare sleep(...) is: from time (blocks) or from asyncio (a coroutine)
  const fromTime = /^\s*from\s+time\s+import\b[^#\n]*\bsleep\b/m.test(rawLines.join('\n'));
  let synchronizedLine = 0; // first blocking call inside a synchronized block or method
  let syncPending = 0;       // saw `synchronized`, its { has not opened yet
  let syncDepth = 0;
  const findings = new Set<string>();
  const add = (level: Finding['level'], message: string, line?: number) => {
    const key = `${level}:${line ?? ''}:${message}`;
    if (!findings.has(key)) {
      findings.add(key);
      result.findings.push({ level, message, ...(line === undefined ? {} : { line }) });
    }
  };
  const multiplier = Number.isFinite(loopFactor) && loopFactor >= 0 ? loopFactor : 10;
  let cpu = 0.05;
  let loopDepth = 0;
  let forDepth = 0;
  let dbDepth = 0;
  const frames: Frame[] = [];
  const indents: { indent: number; forLoop: boolean }[] = [];
  let pending: PendingLoop | undefined;
  const indentLanguage = language === 'python' || language === 'ruby';
  const enterLoop = (line: number, forLoop: boolean) => {
    if (loopDepth > 0) {
      cpu += 2;
      add('warn', 'Nested loops may be O(n^2)', line);
    }
    loopDepth++;
    if (forLoop) forDepth++;
  };
  const leaveLoop = (forLoop: boolean) => {
    loopDepth--;
    if (forLoop) forDepth--;
  };
  // a loop inside a loop runs its body the product of both counts
  const times = () => (loopDepth > 0 ? multiplier ** loopDepth : 1);
  const countCall = (kind: CallKind, line: number, awaited: boolean) => {
    result[kind] += times();
    if (syncDepth > 0 && (kind === 'dbCalls' || kind === 'httpCalls')) synchronizedLine ||= line;
    if (loopDepth > 0) {
      add('bad', `N+1: ${kindNames[kind]} call inside a loop (line ${line}) ~x${times()} per request; batch it (IN (...)/findMany/Promise.all/DataLoader)`, line);
      if (language === 'ts' && forDepth > 0 && awaited) add('info', 'sequential awaits; Promise.all would cut latency', line);
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const { text, literals } = lines[index];
    const line = index + 1;
    if (rawLines[index].trim()) cpu += 0.02;
    const passwords = countMatches(passwordWork, text);
    if (passwords) {
      // bcrypt doubles its work per cost step: cost 10 ≈ 65 ms of CPU, 12 ≈ 260 ms
      const cost = Number(/\b(?:cost|rounds|log_rounds|workFactor)\s*[:=]\s*(\d{1,2})\b|[(,]\s*(\d{1,2})\s*\)/.exec(rawLines[index])?.slice(1).find(Boolean) ?? 10);
      const ms = /bcrypt/i.test(text) && cost >= 4 && cost <= 20 ? Math.round(65 * 2 ** (cost - 10)) : 65;
      const hashes = passwords * times();
      if (language === 'ts' && /bcryptjs|Sync\s*\(/.test(text)) {
        // runs on the event loop itself: JS cost (bcryptjs is ~3x slower than native), divided back by the runtime factor the engine applies
        cpu += (hashes * ms * (/bcryptjs/.test(text) ? 3 : 1)) / 2;
        add('bad', `Password hashing ≈ ${ms} ms on the event loop (bcryptjs / *Sync): nothing else runs meanwhile. Use native async bcrypt`, line);
      } else {
        result.cryptoMs += hashes * ms;
        add('warn', language === 'ts'
          ? `Password hashing ≈ ${ms} ms of CPU on the libuv pool (UV_THREADPOOL_SIZE, 4 per process)`
          : `Password hashing ≈ ${ms} ms of CPU per call`, line);
      }
    }
    if (language === 'python') {
      const io = syncIO.exec(text);
      if (io && !/\bawait\s+$/.test(text.slice(0, io.index)) && inAsyncDef(index)) {
        if (result.handlers !== 'blocking') add('bad', 'Sync I/O (requests, psycopg2, boto3) inside async def holds the event loop for the whole round trip: each process serves one request at a time. Use httpx.AsyncClient / asyncpg / aioboto3, or a plain def handler', line);
        result.handlers = 'blocking';
      }
      if (route.test(text) && index + 1 < rawLines.length && /^\s*def\b/.test(lines[index + 1].text) && !result.handlers) {
        result.handlers = 'threadpool';
        add('warn', 'A plain def route runs in the thread pool: 40 threads per process by default, each held for the whole request', line + 1);
      }
    }
    if (language === 'csharp' && /\.Result\b|\.Wait\(\s*\)|GetAwaiter\(\)\.GetResult\(\)/.test(text)) {
      result.syncOverAsync = true;
      add('bad', 'Blocking on a Task (.Result / .Wait()) holds a thread-pool thread: under a spike the pool starves and grows only a few threads per second', line);
    }
    if (language === 'java' && /\bsynchronized\b/.test(text)) syncPending = line;
    cpu += countMatches(jsonWork, text) * 0.05;
    cpu += countMatches(hashWork, text) * 0.01;
    const regexes = countMatches(regexWork, text);
    cpu += (regexes + literals.filter(item => item.regex).length) * 0.02;
    cpu += countMatches(sortWork, text) * 0.1;
    const heavy = countMatches(heavyWork, text);
    if (heavy) {
      cpu += heavy * 40;
      add('warn', 'Image, PDF or browser processing is CPU-intensive', line);
    }
    cpu += countMatches(templateWork, text) * 0.5;
    if (language === 'ts' && countMatches(syncWork, text)) add('bad', 'Synchronous filesystem or process call blocks the event loop', line);
    for (const item of literals) {
      if ((item.regex || regexes > 0) && nestedQuantifier(item.value)) add('warn', 'Nested regex quantifiers may cause ReDoS', line);
    }
    if (regexes > 0 && nestedQuantifier(text)) add('warn', 'Nested regex quantifiers may cause ReDoS', line);
    for (const match of text.matchAll(waits)) {
      const name = match[0].slice(0, -1).trim();
      const duration = waitDuration(text, match.index + match[0].length, name, language);
      const ms = (Number.isFinite(duration) ? duration : 100) * times();
      // time.sleep inside async def doesn't yield: the whole event loop stops for it (an awaited
      // asyncio.sleep, or a sleep imported from asyncio, yields)
      const awaited = /\bawait\s+$/.test(text.slice(0, match.index));
      const blocking = name === 'time.sleep' || (name === 'sleep' && fromTime);
      if (language === 'python' && blocking && !awaited && inAsyncDef(index)) {
        result.blockMs += ms;
        add('bad', `time.sleep in an async handler blocks the event loop for ${ms} ms: nothing else runs meanwhile. Use await asyncio.sleep`, line);
      } else {
        result.waitMs += ms;
        add('warn', `Fixed wait adds ${ms} ms of latency`, line);
      }
    }

    const calls = callsOnLine(text, language);
    const sql = new Map<number, Literal>();
    for (const item of literals) {
      if (!item.regex && /^\s*(?:SELECT|INSERT|UPDATE|DELETE)\b/i.test(item.value)) sql.set(item.column, item);
    }
    const trimmed = text.trim();
    let indentLoopColumn = -1;
    let indentForLoop = false;
    let indent = 0;
    if (indentLanguage && trimmed) {
      const whitespace = /^\s*/.exec(text)![0];
      indent = whitespace.replaceAll('\t', '    ').length;
      while (indents.length && indent <= indents[indents.length - 1].indent) leaveLoop(indents.pop()!.forLoop);
      const header = language === 'python'
        ? /^\s*(?:async\s+)?(?:for|while)\b[^:]*:/.exec(text)
        : /^\s*(?:for|while)\b[^;]*|\.(?:each|map|for_each)\b[^{}]*\bdo\b/.exec(text);
      if (header) {
        indentLoopColumn = header.index + header[0].length;
        indentForLoop = /\bfor\b|\.each\b/.test(header[0]);
      }
    }

    // Walk only syntax relevant to loop bodies and operation positions. Marked
    // delimiter frames make braces in nested conditionals and callbacks harmless.
    const tokens = /\b(?:for|foreach|while|await)\b|\b(?:forEach|map|each)\b(?=\s*[(\{])|[{}()[\];]/g;
    const positions = Array.from(text.matchAll(tokens), match => ({ column: match.index, word: match[0].length > 1 ? match[0] : '' }));
    if (sql.size || indentLoopColumn >= 0) {
      for (const column of sql.keys()) positions.push({ column, word: '' });
      if (indentLoopColumn >= 0 && !positions.some(event => event.column === indentLoopColumn)) positions.push({ column: indentLoopColumn, word: '' });
      positions.sort((a, b) => a.column - b.column);
    }
    // The event walker also handles a body without braces following a for header.
    const singleLoops: PendingLoop[] = [];
    let awaiting = false;
    let previous = 0;
    for (const { column, word } of positions) {
      const char = text[column];
      const between = text.slice(previous, column);
      if (pending?.stage === 'body') {
        if (char === ';' && !between.trim()) pending = undefined;
        else if (between.trim() || char !== '{') {
          singleLoops.push(pending);
          enterLoop(pending.line, pending.forLoop);
          pending = undefined;
        }
      }
      if (column === indentLoopColumn) {
        enterLoop(line, indentForLoop);
        indents.push({ indent, forLoop: indentForLoop });
      }
      const operation = calls.get(column);
      if (operation) countCall(operation.kind, line, awaiting);
      const statement = sql.get(column);
      if (statement) {
        if (!dbDepth) countCall('dbCalls', line, awaiting);
        const query = statement.value;
        if (/^\s*SELECT\s+\*/i.test(query)) add('info', 'SELECT * fetches every column', line);
        if (/^\s*SELECT\b/i.test(query) && /\bFROM\b/i.test(query) && !/\b(?:LIMIT|TOP|FETCH|COUNT|SUM|AVG|MIN|MAX|EXISTS)\b/i.test(query) && !/\b(?:WHERE|AND)\s+(?:\w+\.)?id\s*=/i.test(query)) {
          add('info', 'List SELECT has no LIMIT; consider pagination', line);
        }
      }
      if (word === 'await') awaiting = true;
      else if (word && (!indentLanguage || language === 'ruby' && ['map', 'each'].includes(word))) {
        const after = text.slice(column + word.length).trimStart();
        if (word === 'forEach' || word === 'map' || word === 'each') {
          // An iterator callback lives inside its call's parentheses or braces.
          pending = { stage: 'iterator', line, forLoop: false, depth: frames.length };
        } else if (after.startsWith('(') || /^await\s*\(/.test(after)) {
          pending = { stage: 'header', line, forLoop: word !== 'while', depth: frames.length };
        } else if (language === 'go' || language === 'rust') {
          pending = { stage: 'brace', line, forLoop: word === 'for', depth: frames.length };
        }
      }
      if (char === '(' || char === '{' || char === '[') {
        const header = pending?.stage === 'header' && char === '(' && frames.length === pending.depth ? pending : undefined;
        const body = pending && frames.length === pending.depth && ((pending.stage === 'iterator' && (char === '{' || char === '(')) || ((pending.stage === 'brace' || pending.stage === 'body') && char === '{'));
        const frame: Frame = { close: char === '(' ? ')' : char === '{' ? '}' : ']', loop: Boolean(body), forLoop: Boolean(body && pending?.forLoop), header, db: operation?.kind === 'dbCalls', sync: char === '{' && syncPending > 0 };
        if (frame.sync) {
          syncPending = 0;
          syncDepth++;
        }
        if (body && pending) {
          enterLoop(pending.line, pending.forLoop);
          pending = undefined;
        }
        if (header) pending = undefined;
        if (frame.db) dbDepth++;
        frames.push(frame);
      } else if (char === ')' || char === '}' || char === ']') {
        const frame = frames[frames.length - 1];
        if (frame?.close === char) {
          frames.pop();
          if (frame.loop) leaveLoop(frame.forLoop);
          if (frame.db) dbDepth--;
          if (frame.sync) syncDepth--;
          if (frame.header) pending = { ...frame.header, stage: 'body', depth: frames.length };
        }
      } else if (char === ';') {
        awaiting = false;
        while (singleLoops.length && frames.length <= singleLoops[singleLoops.length - 1].depth) leaveLoop(singleLoops.pop()!.forLoop);
      }
      previous = column + (word.length || 1);
    }
    if (pending?.stage === 'body' && text.slice(previous).trim()) {
      enterLoop(line, pending.forLoop);
      leaveLoop(pending.forLoop);
      pending = undefined;
    }
    while (singleLoops.length) leaveLoop(singleLoops.pop()!.forLoop);
  }

  if (synchronizedLine) {
    result.pinned = true;
    add('warn', 'synchronized around blocking I/O pins virtual threads to their carrier on JDK 21–23 (fixed in JDK 24, JEP 491); use ReentrantLock', synchronizedLine);
  }
  if (!result.dbCalls && !result.cacheCalls && !result.httpCalls) add('info', 'pure CPU handler');
  const speed = Number.isFinite(cpuSpeed) ? cpuSpeed : 1;
  result.cpuMs = Math.max(0.05, Number((cpu * speed).toFixed(2)));
  result.findings.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity));
  return result;
}
