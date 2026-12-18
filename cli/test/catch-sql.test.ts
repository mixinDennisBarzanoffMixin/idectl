import { expect, test } from "bun:test"
import { defs } from "../src/catch-sql"

const file = `CREATE TABLE a (id INT);

CREATE OR REPLACE FUNCTION public."Check"(x INT) RETURNS INT
LANGUAGE plpgsql AS $body$
BEGIN
  RETURN x;
END;
$body$;

CREATE FUNCTION quoted() RETURNS INT LANGUAGE sql AS 'select 1';

CREATE FUNCTION other() RETURNS INT LANGUAGE plpgsql AS $$
BEGIN
  RETURN 2;
END;
$$;
`

test("each dollar-quoted function body is found with its file lines", () => {
  const rows = defs(file)
  expect(rows.map((row) => [row.name, row.first, row.last])).toEqual([["Check", 4, 8], ["other", 12, 16]])
  expect(rows[0].body.split("\n")[0]).toBe("")
})

test("a function written with a quoted string does not take the next function's body", () => {
  expect(defs(file).some((row) => row.name === "quoted")).toBe(false)
})
