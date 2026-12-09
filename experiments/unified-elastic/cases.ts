export const EXTRA: { name: string; php: string }[] = [
	{ name: 'md5chain', php: `$h = 'seed'; for ($i = 0; $i < 20000; $i++) { $h = md5($h . $i); } return $h;` },
	{ name: 'sha256', php: `return hash('sha256', str_repeat('abcdefgh', 100000));` },
	{ name: 'serialize', php: `$a = []; for ($i = 0; $i < 3000; $i++) { $a["k$i"] = [$i, "v$i", $i * 1.5, null, true]; } return md5(serialize($a)) . strlen(json_encode($a));` },
	{ name: 'preg2', php: `$s = str_repeat("The quick brown fox 123 jumps over 4567 lazy dogs. ", 200); return preg_replace_callback('/\\d+/', fn($m) => $m[0] * 2, $s) . preg_match_all('/\\b\\w{5}\\b/', $s);` },
	{ name: 'sprintf', php: `$o = ''; for ($i = 0; $i < 2000; $i++) { $o .= sprintf('%05d|%8.3f|%s|%x;', $i, $i / 7, strrev("n$i"), $i * 31); } return md5($o);` },
	{ name: 'sortmulti', php: `mt_srand(42); $a = []; for ($i = 0; $i < 20000; $i++) { $a[] = ['k' => mt_rand(), 's' => 'x' . mt_rand(0, 999)]; } usort($a, fn($x, $y) => [$x['s'], $x['k']] <=> [$y['s'], $y['k']]); return md5(json_encode(array_slice($a, 0, 500)));` },
	{ name: 'strfuncs', php: `$s = str_repeat('Hello, World! ', 5000); return md5(strtoupper($s) . ucwords(strtolower($s)) . wordwrap(substr($s, 0, 4000), 40, "\\n", true) . str_pad('x', 100, 'ab') . number_format(1234567.891, 2));` },
	{ name: 'mb', php: `$s = str_repeat('Zażółć gęślą jaźń ', 300); return mb_strtoupper($s) === mb_strtoupper($s) ? md5(mb_strtoupper($s) . mb_substr($s, 5, 50) . mb_strlen($s)) : '';` },
	{ name: 'datetime', php: `$d = new DateTime('2020-02-29 12:34:56', new DateTimeZone('UTC')); $o = ''; for ($i = 0; $i < 500; $i++) { $d->modify('+1 day 3 hours'); $o .= $d->format('c|N|z|t;'); } return md5($o);` },
	{ name: 'closures', php: `$f = fn($x) => fn($y) => $x * $y + 1; $s = 0; for ($i = 0; $i < 50000; $i++) { $s += $f($i)($i + 1) % 1000; } return $s . array_sum(array_map(fn($v) => $v ** 2, range(1, 5000)));` },
	{ name: 'generators', php: `$g = (function () { for ($i = 0; $i < 100000; $i++) { yield $i => $i * 2; } })(); $s = 0; foreach ($g as $k => $v) { $s += $k ^ $v; } return $s;` },
	{ name: 'exceptions', php: `$c = 0; for ($i = 0; $i < 3000; $i++) { try { if ($i % 3 == 0) throw new RuntimeException("e$i"); $c++; } catch (Exception $e) { $c += strlen($e->getMessage()); } } return $c;` }
];
