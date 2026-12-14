import test from "node:test";
import assert from "node:assert/strict";
import { titleFormulas, titleMathML } from "../.tests-build/title-math.js";

const formulas = (title) =>
  Array.from(titleFormulas(title), (part) => part.tex);

test("the native title example gets a real subscript while preserving the surrounding title", () => {
  const title =
    "Transformed $\\ell_1$ Regularizations for Robust Principal Component Analysis";
  const [{ start, end, tex }] = titleFormulas(title);
  assert.equal(title.slice(0, start), "Transformed ");
  assert.equal(
    title.slice(end),
    " Regularizations for Robust Principal Component Analysis",
  );
  assert.match(titleMathML(tex), /<msub><mi[^>]*>ℓ<\/mi><mn>1<\/mn><\/msub>/);
});

test("multiple math delimiters and grouped scripts render inline", () => {
  const title =
    "$\\ell_{2,1}$, $$\\alpha^2$$, \\(x_i\\) and \\[\\frac{1}{n}\\]";
  assert.deepEqual(formulas(title), [
    "\\ell_{2,1}",
    "\\alpha^2",
    "x_i",
    "\\frac{1}{n}",
  ]);
  for (const [i, tag] of ["msub", "msup", "msub", "mfrac"].entries()) {
    const markup = titleMathML(formulas(title)[i]);
    assert.ok(markup.includes("<" + tag + ">"));
    assert.doesNotMatch(markup, /display="block"/);
  }
});

test("prices, escaped dollars and incomplete markup stay plain", () => {
  for (const title of [
    "$10 to $25",
    "From $5–$8",
    "\\$x\\$",
    "$\\ell_1",
    "$$x$",
    "\\(x",
    "USD $100 and $200",
    "No math here",
  ]) {
    assert.deepEqual(formulas(title), [], title);
  }
  assert.deepEqual(formulas("A $20 sensor for $x_i$ estimation"), ["x_i"]);
  assert.deepEqual(formulas("$" + "a".repeat(257) + "$"), []);
});

test("invalid or interactive formulas fall back to the original title", () => {
  for (const tex of [
    "\\unknownLatex{2}",
    "x^{2",
    "\\href{https://example.com}{x}",
    "\\includegraphics{test.png}",
    "\\def\\x{\\x}\\x",
  ]) {
    assert.equal(titleMathML(tex), null, tex);
  }
});
