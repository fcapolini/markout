import * as acorn from 'acorn';
import { NodeType } from './dom';
import * as dom from './server-dom';

//TODO: add support for single-word, unquoted attribute values for HTML compatibility

export const SKIP_CONTENT_TAGS = new Set(['SCRIPT', 'CODE']);
// elements whose content is text rather than markup: an interpolation
// inside one can't be wrapped in comment markers, because the browser reads
// those back as literal characters rather than as comments. They hold their
// whole content as one node instead, with the marker just outside the tag.
//
// Nothing in one is a tag, either -- these are HTML's raw text and escapable
// raw text elements, and a browser reads to the closing tag without ever
// looking for another one. So `p::before { content: "<b>" }` is a string,
// `a<b {}` is a selector, and a CSS comment may say `<template>` without
// opening anything. Parsing them as markup produced errors about tags
// nobody wrote (spec 13.2.5.1)
export const ATOMIC_TEXT_TAGS = new Set(['STYLE', 'TITLE', 'TEXTAREA']);
// raw text elements: entities are neither decoded on parse nor emitted on
// serialization, as browsers don't decode them either (HTML spec 13.2.5.1)
export const RAW_TEXT_TAGS = new Set(['SCRIPT', 'STYLE']);
const SLASH = '/'.charCodeAt(0);
const DASH = '-'.charCodeAt(0);
const GT = '>'.charCodeAt(0);
const EQ = '='.charCodeAt(0);
const QUOT = '"'.charCodeAt(0);
const APOS = "'".charCodeAt(0);
const DOLLAR = '$'.charCodeAt(0);
const STAR = '*'.charCodeAt(0);
const PLUS = '+'.charCodeAt(0);
const BANG = '!'.charCodeAt(0);
const LEXP = '${';
const REXP = '}'.charCodeAt(0);

/**
 * Thrown to unwind the stack when an irrecoverable error is found. The error
 * itself is collected in `Source.errors` before throwing, so this carries no
 * message; anything else escaping the parser is a bug and must not be
 * mistaken for a syntax error.
 */
class ParseAbort extends Error {}

export function parse(
  s: string,
  fname: string,
  ret?: Source,
  sanitize = true
): Source {
  ret || (ret = new Source(s, fname));
  try {
    parseNodes(ret.doc, ret, 0, ret.errors);
  } catch (e) {
    if (!(e instanceof ParseAbort)) {
      throw e;
    }
    // nop: the error was already collected in ret.errors
  }
  const doc = ret.doc as dom.ServerDocument;
  doc.childNodes.forEach(n => (n.parentElement = null));
  if (sanitize) {
    // sanitize doc
    doc.documentElement ||
      doc.childNodes.push(new dom.ServerElement(doc, 'HTML', doc.loc));
    let head, body;
    doc.documentElement!.childNodes.forEach(n => {
      if (n.nodeType === NodeType.ELEMENT) {
        const e = n as unknown as dom.ServerElement;
        e.tagName === 'HEAD' && (head = e);
        e.tagName === 'BODY' && (body = e);
      }
    });
    body ||
      doc.documentElement!.appendChild(
        (body = new dom.ServerElement(doc, 'BODY', doc.loc))
      );
    head ||
      doc.documentElement!.insertBefore(
        (head = new dom.ServerElement(doc, 'HEAD', doc.loc)),
        body
      );
    doc.documentElement!.tagName = 'HTML';
  }
  return ret;
}

function parseNodes(
  p: dom.ServerElement,
  src: Source,
  i: number,
  errors: PageError[]
) {
  const s = src.s;
  let i1 = i;
  let i2;
  let closure;
  let i3 = i;
  let i4;
  let closetag: string | null = null;
  while ((i2 = s.indexOf('<', i1)) >= 0) {
    i4 = i2;
    i1 = i2 + 1;
    (closure = s.charCodeAt(i1) === SLASH) && i1++;
    if ((i2 = skipName(src, i1)) > i1) {
      if (i4 > i3) {
        parseText(p, src, i3, i4, errors);
      }
      if (closure) {
        const name = s.substring(i1, i2).toUpperCase();
        i2 = skipBlanks(s, i2);
        if (s.charCodeAt(i2) === GT) {
          if (name === p.tagName) {
            i1 = i2 + 1;
            closetag = name;
            break;
          } else {
            errors.push(
              new PageError(
                'error',
                `Found </${name}> instead of </${p.tagName}>`,
                src.loc(i1, i1)
              )
            );
            throw new ParseAbort();
          }
        } else {
          errors.push(
            new PageError(
              'error',
              `Unterminated close tag ${name}`,
              src.loc(i1, i1)
            )
          );
          throw new ParseAbort();
        }
      } else {
        i1 = parseElement(p, src, i1, i2, errors);
      }
      i3 = i1;
    } else if (!closure && (i2 = skipComment(src, i1, errors)) > i1) {
      if (i4 > i3) {
        parseText(p, src, i3, i4, errors);
      }
      const a = i1 + 3;
      const b = i2 - 3;
      p.appendChild(
        new dom.ServerComment(p.ownerDocument, s.substring(a, b), src.loc(a, b))
      );
      i3 = i1 = i2;
    }
  }
  if (!p.tagName.startsWith('#') && closetag !== p.tagName) {
    errors.push(
      new PageError('error', `Expected </${p.tagName}>`, src.loc(i1, i1))
    );
    throw new ParseAbort();
  }
  return i1;
}

function parseElement(
  p: dom.ServerElement,
  src: Source,
  i1: number,
  i2: number,
  errors: PageError[]
): number {
  const s = src.s;
  const tagName = s.substring(i1, i2).toUpperCase();
  const loc = src.loc(i1 - 1, i2);
  const e =
    tagName === 'TEMPLATE'
      ? new dom.ServerTemplateElement(p.ownerDocument, loc)
      : new dom.ServerElement(p.ownerDocument, tagName, loc);
  p.appendChild(e);
  i1 = parseAttributes(e, src, i2, errors);
  i1 = skipBlanks(s, i1);
  let selfclose = false;
  if ((selfclose = s.charCodeAt(i1) === SLASH)) {
    i1++;
  }
  if (s.charCodeAt(i1) != GT) {
    errors.push(
      new PageError('error', `Unterminated tag ${e.tagName}`, src.loc(i1, i1))
    );
    throw new ParseAbort();
  }
  i1++;
  if (!selfclose && !dom.VOID_ELEMENTS.has(e.tagName)) {
    if (SKIP_CONTENT_TAGS.has(e.tagName)) {
      const res = skipContent(e.tagName, src, i1, errors);
      if (!res) {
        errors.push(
          new PageError(
            'error',
            `Unterminated tag ${e.tagName}`,
            src.loc(i1, i1)
          )
        );
        throw new ParseAbort();
      }
      if (res.i0 > i1) {
        e.appendChild(
          new dom.ServerText(
            e.ownerDocument,
            s.substring(i1, res.i0),
            src.loc(i1, res.i0),
            !RAW_TEXT_TAGS.has(e.tagName)
          )
        );
      }
      i1 = res.i2;
    } else if (ATOMIC_TEXT_TAGS.has(e.tagName)) {
      // read to the closing tag without looking for others, then hand the
      // span to parseText -- which routes it to parseAtomicText, so `${...}`
      // in a stylesheet or a title still works
      const res = skipContent(e.tagName, src, i1, errors);
      if (!res) {
        errors.push(
          new PageError('error', `Unterminated tag ${e.tagName}`, src.loc(i1, i1))
        );
        throw new ParseAbort();
      }
      if (res.i0 > i1) {
        parseText(e, src, i1, res.i0, errors);
      }
      i1 = res.i2;
    } else {
      i1 = parseNodes(e, src, i1, errors);
    }
  }
  e.loc.end = src.pos(i1);
  e.loc.i2 = i1;
  return i1;
}

function parseAttributes(
  e: dom.ServerElement,
  src: Source,
  i2: number,
  errors: PageError[]
) {
  const s = src.s;
  let i1 = skipBlanksAndComments(s, i2);
  while ((i2 = skipName(src, i1, true)) > i1) {
    const name = s.substring(i1, i2);
    if (name.charCodeAt(0) === DOLLAR) {
      errors.push(
        new PageError(
          'error',
          `Attribute names cannot start with "$" (use ":" prefix for directives like ":aka", ":if", ":foreach")`,
          src.loc(i1, i2)
        )
      );
      throw new ParseAbort();
    }
    if (hasAttribute(e, name)) {
      errors.push(
        new PageError(
          'error',
          `Duplicated attribute "${name}"`,
          src.loc(i1, i1)
        )
      );
      throw new ParseAbort();
    }
    const a = new dom.ServerAttribute(
      e.ownerDocument,
      e,
      name,
      null,
      src.loc(i1, i2)
    );
    i1 = skipBlanksAndComments(s, i2);
    if (s.charCodeAt(i1) === EQ) {
      i1 = skipBlanksAndComments(s, i1 + 1);
      const quote = s.charCodeAt(i1);
      a.valueLoc = src.loc(i1, i1);
      if (a && (quote === QUOT || quote === APOS)) {
        i1 = parseValue(
          a,
          src,
          i1 + 1,
          quote,
          String.fromCharCode(quote),
          errors
        );
      } else if (a && s.startsWith(LEXP, i1)) {
        i1 = parseValue(a, src, i1 + LEXP.length, quote, '}', errors);
      } else {
        // we don't support unquoted attribute values
        errors.push(
          new PageError('error', 'Missing attribute value', src.loc(i1, i1))
        );
        throw new ParseAbort();
      }
    }
    i1 = skipBlanksAndComments(s, i1);

    // patch "class" attribute behavior
    if (name.toLowerCase() === 'class' && typeof a.value !== 'object') {
      e.className = a.value ?? '';
      e.delAttributeNode(a);
    }

    // patch "style" attribute behavior
    if (name.toLowerCase() === 'style' && typeof a.value !== 'object') {
      e.style = a.value ?? '';
      e.delAttributeNode(a);
    }
  }
  return i1;
}

function parseValue(
  a: dom.ServerAttribute,
  src: Source,
  i1: number,
  quote: number,
  term: string,
  errors: PageError[]
) {
  if (quote === DOLLAR) {
    return parseUnquotedExpressionValue(a, src, i1, errors);
  }
  // filled by the scan that finds where this value ENDS, and read by the one
  // that parses what is in it: the same expressions, at the same offsets,
  // parsed once. See valueEnd
  const parsed: ExpCache = new Map();
  const ret = parseLiteralValue(a, src, i1, quote, term, errors, parsed);
  if (typeof a.value === 'string' && a.value.includes(LEXP)) {
    parseQuotedValueExpression(a, src, errors, parsed);
  }
  return ret;
}

/**
 * Expressions already parsed while scanning one attribute value, by the
 * offset acorn was asked to start at.
 *
 * Lives for one attribute and is passed by hand rather than kept anywhere:
 * a parse cache outliving what it describes is the shape of half the
 * failures in docs/design/silent-failures.md, and there is nothing here that
 * needs it to.
 */
type ExpCache = Map<number, acorn.Expression>;

function parseLiteralValue(
  a: dom.ServerAttribute,
  src: Source,
  i1: number,
  quote: number,
  term: string,
  errors: PageError[],
  parsed: ExpCache
) {
  const s = src.s;
  let i2 = valueEnd(src, i1, term, parsed);
  if (i2 < 0) {
    errors.push(
      new PageError('error', 'Unterminated attribute value', src.loc(i1, i1))
    );
    throw new ParseAbort();
  } else {
    a.quote = String.fromCharCode(quote);
    let j = i2 + term.length;
    while (j < s.length && s.charCodeAt(j) === term.charCodeAt(0)) {
      i2++;
      j++;
    }
    a.value = dom.unescapeAttribute(s.substring(i1, i2));
    i1 = i2 + term.length;
    a.loc.end = src.pos(i1);
    a.loc.i2 = i1;
    a.valueLoc!.end = src.pos(i1);
    a.valueLoc!.i2 = i1;
  }
  return i1;
}

/**
 * Where a quoted attribute value ends: the first `term` that is not inside a
 * `${...}`.
 *
 * HTML ends an attribute at the first matching quote, and that is HTML's own
 * rule -- but `${...}` already suppresses the other delimiter. `>` inside an
 * expression does not end the tag, so a quote ending the attribute was the
 * one place a delimiter was still live inside an expression, and it made
 * `:v="${"x"}"` a `SyntaxError` pointing inside the expression at nothing the
 * author got wrong. See issue #30.
 *
 * The fast path is the old one and is what every attribute without an
 * expression takes: no `${` before the candidate quote means nothing can be
 * hiding it. Only when one opens first does this walk the expressions, and
 * it asks acorn where each ends rather than trying to lex JavaScript here --
 * strings, template literals, object literals and nested `${}` all end where
 * acorn says they do, and there is no second implementation of that to
 * disagree with the one doing the real parse a moment later.
 *
 * No cheaper test is sound, which is worth recording so it is not looked for
 * again. "Is there a `}` between the last `${` and the candidate" gets
 * `${f({}) + "x"}` wrong, and every variant fails on a brace inside the
 * expression -- because deciding whether an offset is inside an expression
 * IS parsing the expression.
 *
 * So it parses, and hands what it parsed to `parseQuotedValueExpression`
 * through `parsed`, which reads it back by the same offset. Nothing is
 * parsed twice: this walk finds where the value ends, that one turns it into
 * literals and expressions, and they agree by construction rather than by
 * both being careful.
 *
 * The reuse is what makes this free rather than merely correct. Measured
 * 2026-08-24, interleaved over three rounds to cancel drift: this site's
 * homepage 37.8ms -> 39.0ms and its heaviest page 81.8ms -> 81.9ms. Parsing
 * each interpolated attribute twice instead cost +3.8ms and +2.9ms, which is
 * what the cache is for.
 */
function valueEnd(src: Source, i1: number, term: string, parsed: ExpCache): number {
  const s = src.s;
  const candidate = s.indexOf(term, i1);
  const open = s.indexOf(LEXP, i1);
  if (candidate < 0 || open < 0 || open > candidate) {
    return candidate;
  }
  let i = i1;
  while (i < s.length) {
    if (s.startsWith(LEXP, i)) {
      const end = expressionEnd(src, i, parsed);
      if (end < 0) {
        // acorn cannot read it, so this is a broken expression rather than a
        // quote to skip. Answer what the old scan would have, and let the
        // expression parse report it where it can say something useful
        return candidate;
      }
      i = end;
      continue;
    }
    if (s.startsWith(term, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * Just past the `}` of the `${...}` starting at `i1`, or -1 if it is not one,
 * recording the expression it had to parse to find out.
 *
 * Parsed with exactly the options `parseExpression` uses -- `locations` and
 * `sourceFile` among them, which is what lets a value name the file and the
 * line it was written in -- so what is cached is what that would have
 * produced, and not a cheaper approximation of it that goes wrong later.
 */
function expressionEnd(src: Source, i1: number, parsed: ExpCache): number {
  const start = skipBlanks(src.s, i1 + LEXP.length);
  try {
    const exp = unwrapParens(
      acorn.parseExpressionAt(src.s, start, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        locations: true,
        sourceFile: src.fname,
        preserveParens: true,
      })
    );
    const close = skipBlanks(src.s, exp.end);
    if (src.s.charCodeAt(close) !== REXP) {
      return -1;
    }
    parsed.set(start, exp);
    return close + 1;
  } catch {
    return -1;
  }
}

/**
 * Given a parsed attribute with a string value that contains
 * interpolated expressions, parse the value into an expression.
 */
function parseQuotedValueExpression(
  a: dom.ServerAttribute,
  src: Source,
  errors: PageError[],
  parsed: ExpCache
) {
  const i1 = a.valueLoc!.i1 + 1; // skip opening quote
  const i2 = a.valueLoc!.i2 - 1; // skip closing quote
  const s = src.s;
  const literals = new Array<{
    start: number;
    end: number;
    loc: acorn.SourceLocation;
    value: string;
  }>();
  const expressions = new Array<acorn.Expression>();
  for (let j1 = i1; j1 < i2;) {
    // look up next expression
    let j2 = s.indexOf(LEXP, j1);
    if (j2 < 0 || j2 >= i2) {
      // trailing literal
      literals.push({
        start: j1,
        end: i2,
        loc: src.loc(j1, i2),
        value: dom.unescapeAttribute(s.substring(j1, i2)),
      });
      break;
    }
    literals.push({
      start: j1,
      end: j2,
      loc: src.loc(j1, j2),
      value: dom.unescapeAttribute(s.substring(j1, j2)),
    });
    j1 = skipBlanks(s, j2 + LEXP.length);
    const exp = parseExpression(src, j1, errors, i2, parsed);
    j2 = skipBlanks(s, exp.end);
    if (s.charCodeAt(j2) !== REXP) {
      errors.push(
        new PageError(
          'error',
          'Unterminated attribute expression',
          src.loc(j1, j1)
        )
      );
      // abort parsing
      throw new ParseAbort();
    }
    expressions.push(exp);
    j1 = j2 + 1;
  }
  literals.length === expressions.length &&
    literals.push({
      start: i2,
      end: i2,
      loc: src.loc(i2, i2),
      value: '',
    });
  if (
    expressions.length === 1 &&
    literals[0].value === '' &&
    literals[1].value === ''
  ) {
    // single expression
    a.value = expressions[0];
    return;
  }
  makeTextInterpolation(a, literals, expressions, src);
}

function makeTextInterpolation(
  a: dom.ServerAttribute,
  literals: {
    start: number;
    end: number;
    loc: acorn.SourceLocation;
    value: string;
  }[],
  expressions: acorn.Expression[],
  src: Source
) {
  const exp: acorn.Expression = {
    type: 'TemplateLiteral',
    quasis: literals.map((lit, i) => ({
      type: 'TemplateElement',
      value: { raw: lit.value, cooked: lit.value },
      tail: i === literals.length - 1,
      start: lit.start,
      end: lit.end,
      loc: lit.loc,
    })),
    expressions: expressions,
    start: a.valueLoc!.i1,
    end: a.valueLoc!.i2,
    loc: src.loc(a.valueLoc!.i1, a.valueLoc!.i2),
  };
  a.value = exp;
}

function parseUnquotedExpressionValue(
  a: dom.ServerAttribute,
  src: Source,
  i1: number,
  errors: PageError[]
) {
  const s = src.s;
  const exp = parseExpression(src, i1, errors);
  let i2 = exp.end;
  i2 = skipBlanks(s, i2);
  if (i2 >= s.length || s.charCodeAt(i2) !== REXP) {
    errors.push(
      new PageError(
        'error',
        'Unterminated attribute expression',
        src.loc(i1, i1)
      )
    );
    // abort parsing
    throw new ParseAbort();
  }
  i2++;
  a.value = exp;
  a.loc.end = src.pos(i2);
  a.loc.i2 = i2;
  a.valueLoc!.end = src.pos(i2);
  a.valueLoc!.i2 = i2;
  return i2;
}

function parseText(
  p: dom.ServerElement,
  src: Source,
  i1: number,
  i2: number,
  errors: PageError[]
) {
  if (ATOMIC_TEXT_TAGS.has(p.tagName)) {
    parseAtomicText(p, src, i1, i2, errors);
  } else {
    parseSplittableText(p, src, i1, i2, errors);
  }
}

function parseAtomicText(
  p: dom.ServerElement,
  src: Source,
  i1: number,
  i2: number,
  errors: PageError[]
) {
  const s = src.s;
  const k = s.indexOf(LEXP, i1);
  if (k < 0 || k >= i2) {
    // static text
    p.appendChild(
      new dom.ServerText(
        p.ownerDocument,
        s.substring(i1, i2),
        src.loc(i1, i2),
        !RAW_TEXT_TAGS.has(p.tagName)
      )
    );
    return;
  }
  const exps = new Array<acorn.Expression>();
  for (let j1 = i1; j1 < i2;) {
    let j2 = s.indexOf(LEXP, j1);
    if (j2 < 0 || j2 >= i2) {
      exps.push({
        type: 'Literal',
        value: s.substring(j1, i2),
        start: j1,
        end: i2,
        loc: src.loc(j1, i2),
      });
      break;
    }
    if (j2 > j1) {
      exps.push({
        type: 'Literal',
        value: s.substring(j1, j2),
        start: j1,
        end: j2,
        loc: src.loc(j1, j2),
      });
    }
    j2 += LEXP.length;
    j1 = skipBlanks(s, j2);
    if (j1 >= i2 || s.charCodeAt(j1) === REXP) {
      errors.push(
        new PageError('error', 'Invalid expression', src.loc(j2, j2))
      );
      break;
    }
    const exp = parseExpression(src, j1, errors);
    j1 = skipBlanks(s, exp.end);
    // an expression not followed by `}` is malformed; without saying so the
    // leftover source would just spill into the page as literal text
    const terminated = s.charCodeAt(j1) === REXP;
    terminated && j1++;
    exps.push(exp);
    if (!terminated) {
      errors.push(
        new PageError('error', 'Unterminated expression', src.loc(j1, j1))
      );
      break;
    }
  }
  // ensure first expression is a string literal so '+' will mean concatenation
  if (exps[0].type !== 'Literal' || typeof exps[0].value !== 'string') {
    exps.unshift({
      type: 'Literal',
      value: '',
      start: i1,
      end: i1,
      loc: src.loc(i1, i1),
    });
  }
  if (exps.length === 1) {
    p.appendChild(
      new dom.ServerText(
        p.ownerDocument,
        exps[0],
        src.loc(i1, i2),
        !RAW_TEXT_TAGS.has(p.tagName)
      )
    );
    return;
  }
  function concat(n: number): acorn.BinaryExpression {
    const start = n > 1 ? exps[n - 1].start : exps[0].start;
    const end = exps[n].end;
    return {
      type: 'BinaryExpression',
      operator: '+',
      left: n > 1 ? concat(n - 1) : exps[0],
      right: exps[n],
      start,
      end,
      loc: src.loc(start, end),
    };
  }
  const exp = concat(exps.length - 1);
  p.appendChild(
    new dom.ServerText(
      p.ownerDocument,
      exp,
      src.loc(i1, i2),
      !RAW_TEXT_TAGS.has(p.tagName)
    )
  );
}

function parseSplittableText(
  p: dom.ServerElement,
  src: Source,
  i1: number,
  i2: number,
  errors: PageError[]
) {
  const s = src.s;
  for (let j1 = i1; j1 < i2;) {
    let j2 = s.indexOf(LEXP, j1);
    if (j2 < 0 || j2 >= i2) {
      p.appendChild(
        new dom.ServerText(
          p.ownerDocument,
          s.substring(j1, i2),
          src.loc(j1, i2)
        )
      );
      break;
    }
    if (j2 > j1) {
      p.appendChild(
        new dom.ServerText(
          p.ownerDocument,
          s.substring(j1, j2),
          src.loc(j1, j2)
        )
      );
    }
    const j0 = j2;
    j2 += LEXP.length;
    j1 = skipBlanks(s, j2);
    if (j1 >= i2 || s.charCodeAt(j1) === REXP) {
      errors.push(
        new PageError('error', 'Invalid expression', src.loc(j2, j2))
      );
      break;
    }
    const exp = parseExpression(src, j1, errors);
    j1 = skipBlanks(s, exp.end);
    // see parseAtomicText: a missing `}` must be reported, not walked past
    const terminated = s.charCodeAt(j1) === REXP;
    terminated && j1++;
    p.appendChild(new dom.ServerText(p.ownerDocument, exp, src.loc(j0, j1)));
    if (!terminated) {
      errors.push(
        new PageError('error', 'Unterminated expression', src.loc(j1, j1))
      );
      break;
    }
  }
}

function parseExpression(
  src: Source,
  i1: number,
  errors: PageError[],
  len?: number,
  /** what the value scan already parsed at this offset, if anything */
  parsed?: ExpCache
) {
  const cached = parsed?.get(i1);
  if (cached) {
    return cached;
  }
  let s = src.s;
  len && (s = s.substring(0, len));
  try {
    // `preserveParens` keeps any wrapping parentheses inside the parsed
    // node's own range. Without it acorn reports the INNER expression's end,
    // so `${(1 + 2)}` leaves the caller looking at `)` where it expects `}`
    const exp = acorn.parseExpressionAt(s, i1, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true,
      sourceFile: src.fname,
      preserveParens: true,
    });
    return unwrapParens(exp);
  } catch (err) {
    // Acorn reports an absolute offset even when parsing from i1.
    const pos =
      err instanceof SyntaxError && 'pos' in err && typeof err.pos === 'number'
        ? err.pos
        : i1;
    errors.push(new PageError('error', `${err}`, src.loc(pos, pos)));
    // abort parsing
    throw new ParseAbort();
  }
}

/**
 * `ParenthesizedExpression` is an acorn extension, not ESTree: estraverse has
 * no visitor keys for it and escodegen couldn't print it. Now that the
 * outermost one has told us where the expression really ends, drop the
 * wrappers again -- keeping that range on the expression itself, since that's
 * what the caller reads to find the closing `}`.
 */
function unwrapParens(exp: acorn.Expression): acorn.Expression {
  const { start, end, loc } = exp;
  const inner = stripParens(exp) as acorn.Expression;
  inner.start = start;
  inner.end = end;
  loc && (inner.loc = loc);
  return inner;
}

function stripParens(node: any): any {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      node[i] = stripParens(node[i]);
    }
    return node;
  }
  if (node && typeof node === 'object' && typeof node.type === 'string') {
    if (node.type === 'ParenthesizedExpression') {
      return stripParens(node.expression);
    }
    for (const key of Object.keys(node)) {
      key === 'loc' || (node[key] = stripParens(node[key]));
    }
  }
  return node;
}

// =============================================================================
// utils
// =============================================================================

function hasAttribute(e: dom.ServerElement, name: string): boolean {
  for (const a of e.attributes) {
    if (a.name === name) {
      return true;
    }
  }
  return false;
}

function skipBlanks(s: string, i: number) {
  while (i < s.length) {
    if (s.charCodeAt(i) > 32) {
      break;
    }
    i++;
  }
  return i;
}

function skipBlanksAndComments(s: string, i: number) {
  i = skipBlanks(s, i);
  while (i < s.length) {
    if (s.startsWith('//', i)) {
      const i2 = s.indexOf('\n', i + 2);
      if (i2 < 0) {
        return s.length;
      }
      i = i2 + 1;
    } else if (s.startsWith('/*', i)) {
      const i2 = s.indexOf('*/', i + 2);
      if (i2 < 0) {
        return s.length;
      }
      i = i2 + 2;
    } else {
      return i;
    }
    i = skipBlanks(s, i);
  }
  return i;
}

function skipContent(
  tag: string,
  src: Source,
  i1: number,
  errors: PageError[]
) {
  const s = src.s;
  let i2;
  while ((i2 = s.indexOf('</', i1)) >= 0) {
    const i0 = i2;
    i1 = i2 + 2;
    i2 = skipName(src, i1);
    if (i2 > i1) {
      if (s.substring(i1, i2).toUpperCase() === tag) {
        i2 = skipBlanks(s, i2);
        if (s.charCodeAt(i2) != GT) {
          errors.push(
            new PageError(
              'error',
              `Unterminated close tag ${tag}`,
              src.loc(i1, i1)
            )
          );
          throw new ParseAbort();
        }
        i2++;
        return { i0, i2 };
      }
    }
    i1 = i2;
  }
  return null;
}

/**
 * Attribute names accept characters tag names don't: `.`, `:` for directive
 * attributes (`:aka`, `:if`, `:foreach`), `*` for wildcard class bindings
 * (`:class-badge-*`), and `+`/`!` for the composite-attribute operators
 * (`class+=`, `class!=`). The lexer stays permissive about where they
 * appear — which names are meaningful is the compiler's judgement, not the
 * parser's.
 */
function skipName(src: Source, i: number, isAttribute = false) {
  const s = src.s;
  while (i < s.length) {
    const code = s.charCodeAt(i);
    if (
      (code < 'a'.charCodeAt(0) || code > 'z'.charCodeAt(0)) &&
      (code < 'A'.charCodeAt(0) || code > 'Z'.charCodeAt(0)) &&
      (code < '0'.charCodeAt(0) || code > '9'.charCodeAt(0)) &&
      code != DASH &&
      code != '_'.charCodeAt(0) &&
      // `+` is here for `class+=` / `style+=`; their `-=` counterparts need
      // nothing, DASH being a name character already. `!` is `class!=` /
      // `style!=`, the same family's third form
      (!isAttribute ||
        (code != '.'.charCodeAt(0) &&
          code != DOLLAR &&
          code != STAR &&
          code != PLUS &&
          code != BANG)) &&
      code != ':'.charCodeAt(0)
    ) {
      break;
    }
    i++;
  }
  return i;
}

function skipComment(src: Source, i1: number, errors: PageError[]) {
  const s = src.s;
  if (
    s.charCodeAt(i1) === '!'.charCodeAt(0) &&
    s.charCodeAt(i1 + 1) === DASH &&
    s.charCodeAt(i1 + 2) === DASH
  ) {
    if ((i1 = s.indexOf('-->', i1 + 3)) < 0) {
      errors.push(
        new PageError('error', 'Unterminated comment', src.loc(i1, i1))
      );
      throw new ParseAbort();
    }
    i1 += 3;
  }
  return i1;
}

export function normalizeText(s?: string): string | undefined {
  return s
    ?.split(/\n\s+/)
    .join('\n')
    .split(/\s{2,}/)
    .join(' ');
}

export class Source {
  s!: string;
  fname: string;
  files: string[];
  linestarts!: number[];
  errors!: PageError[];
  doc!: dom.ServerDocument;

  constructor(s: string, fname: string) {
    this.reset(s);
    this.fname = fname;
    this.files = [];
  }

  reset(s: string) {
    this.s = s = s.trimEnd();
    this.linestarts = [0];
    this.errors = [];
    this.doc = new dom.ServerDocument(this.loc(0, s.length));
    for (let i1 = 0, i2; (i2 = s.indexOf('\n', i1)) >= 0; i1 = i2 + 1) {
      this.linestarts.push(i2 + 1);
    }
  }

  addError(
    type: 'error' | 'warning',
    msg: string,
    loc: acorn.SourceLocation | null | undefined
  ) {
    this.errors.push(new PageError(type, msg, loc));
  }

  pos(n: number): acorn.Position {
    const max = this.linestarts.length - 1;
    let i1 = 0,
      i2 = max;
    while (i1 < i2) {
      const j = i1 + Math.floor((i2 - i1) / 2);
      const n1 = this.linestarts[j];
      const n2 = j < max ? this.linestarts[j + 1] : n1;
      if (n >= n1 && n < n2) {
        i1 = i2 = j;
      } else if (n >= n2) {
        i1 = j + 1;
      } else if (n < n1) {
        i2 = j;
      }
    }
    return {
      // 1-based
      line: i1 + 1,
      // 0-based
      column: n - this.linestarts[i1],
    };
  }

  loc(i1: number, i2: number): dom.SourceLocation {
    return {
      source: this.fname,
      start: this.pos(i1),
      end: this.pos(i2),
      i1,
      i2,
    };
  }

  get lineCount() {
    return this.linestarts.length;
  }
}

export class PageError {
  type: 'error' | 'warning';
  msg: string;
  loc?: acorn.SourceLocation;

  constructor(
    type: 'error' | 'warning',
    msg: string,
    loc: acorn.SourceLocation | null | undefined
  ) {
    this.type = type;
    this.msg = msg;
    this.loc = loc ?? undefined;
  }
}
