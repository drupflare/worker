<?php

if (!function_exists('ldap_connect') && !function_exists('cfw_ldap_installed')) {
	function cfw_ldap_installed(): bool
	{
		return true;
	}

	// __CFW_LDAP_CONSTANTS__

	/** a link; errno and error hold the last call's result, as ext-ldap keeps them per link */
	class CfwLdapLink
	{
		public int $id;
		public int $errno = 0;
		public string $error = '';

		public function __construct(int $id)
		{
			$this->id = $id;
		}
	}

	/** the entries a search returned, held here because the host already read them all */
	class CfwLdapResult
	{
		public function __construct(public array $entries) {}
	}

	/** one entry of a result, by its position */
	class CfwLdapEntry
	{
		public function __construct(public CfwLdapResult $result, public int $index) {}
	}

	/**
	 * Sends one call to the host through the park and folds the reply into the link.
	 *
	 * @param array<string, mixed> $req
	 *   The call: its op, the link id and the arguments.
	 * @param mixed $link
	 *   The link the call ran on, or NULL for a call with none.
	 *
	 * @return array<string, mixed>
	 *   `['ok' => value]`, or `['err' => code, 'msg' => text]` when the call failed.
	 */
	function cfw_ldap_wire(array $req, $link = null): array
	{
		$raw = @stream_socket_client('cfwpark+ldap://' . base64_encode(json_encode($req)));
		$reply = is_string($raw) ? json_decode($raw, true) : null;
		if (!is_array($reply)) {
			$reply = ['err' => 81, 'msg' => 'drupflare: the ldap park is unavailable'];
		}
		if ($link instanceof CfwLdapLink) {
			$link->errno = isset($reply['err']) ? (int) $reply['err'] : 0;
			$link->error = isset($reply['err']) ? (string) ($reply['msg'] ?? '') : '';
		}
		return $reply;
	}

	/**
	 * Answers a call this stand-in does not perform, with an error rather than a silent success.
	 *
	 * @param mixed $link
	 *   The link, or NULL.
	 * @param int $code
	 *   The LDAP result code to report.
	 * @param string $why
	 *   What is not supported.
	 *
	 * @return bool
	 *   Always FALSE.
	 */
	function cfw_ldap_unsupported($link, int $code, string $why): bool
	{
		if ($link instanceof CfwLdapLink) {
			$link->errno = $code;
			$link->error = $why;
		}
		return false;
	}

	/**
	 * Splits an entry array into attribute names and their values, dropping ext-ldap's count keys.
	 *
	 * @param mixed $entry
	 *   An attribute array, as ldap_add() and ldap_mod_*() take it.
	 *
	 * @return array<string, array<int, string>>
	 */
	function cfw_ldap_attrs($entry): array
	{
		$out = [];
		foreach ((array) $entry as $name => $vals) {
			if ($name === 'count' || is_int($name)) {
				continue;
			}
			$list = [];
			foreach ((array) $vals as $k => $v) {
				if ($k !== 'count') {
					$list[] = (string) $v;
				}
			}
			$out[(string) $name] = $list;
		}
		return $out;
	}

	/**
	 * Builds the changes ldap_modify() and the ldap_mod_*() calls send.
	 *
	 * @return array<int, array{op: string, attribute: string, values: array<int, string>}>
	 */
	function cfw_ldap_changes(string $op, $entry): array
	{
		$changes = [];
		foreach (cfw_ldap_attrs($entry) as $name => $values) {
			$changes[] = ['op' => $op, 'attribute' => $name, 'values' => $values];
		}
		return $changes;
	}

	function cfw_ldap_search($link, string $scope, $base, $filter, $attributes, $sizelimit)
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(
			[
				'op' => 'search',
				'id' => $link->id,
				'base' => (string) $base,
				'scope' => $scope,
				'filter' => (string) $filter,
				'attributes' => array_values(array_map('strval', (array) $attributes)),
				'sizelimit' => (int) $sizelimit,
			],
			$link,
		);
		if (!isset($reply['ok']) || !is_array($reply['ok'])) {
			return false;
		}
		return new CfwLdapResult($reply['ok']);
	}

	/**
	 * @return CfwLdapResult|false
	 */
	function ldap_search(
		$link,
		$base,
		$filter,
		$attributes = [],
		$attrs_only = false,
		$sizelimit = -1,
		$timelimit = -1,
		$deref = 0,
		$controls = null,
	) {
		return cfw_ldap_search($link, 'sub', $base, $filter, $attributes, $sizelimit);
	}

	/**
	 * @return CfwLdapResult|false
	 */
	function ldap_list(
		$link,
		$base,
		$filter,
		$attributes = [],
		$attrs_only = false,
		$sizelimit = -1,
		$timelimit = -1,
		$deref = 0,
		$controls = null,
	) {
		return cfw_ldap_search($link, 'one', $base, $filter, $attributes, $sizelimit);
	}

	/**
	 * @return CfwLdapResult|false
	 */
	function ldap_read(
		$link,
		$base,
		$filter,
		$attributes = [],
		$attrs_only = false,
		$sizelimit = -1,
		$timelimit = -1,
		$deref = 0,
		$controls = null,
	) {
		return cfw_ldap_search($link, 'base', $base, $filter, $attributes, $sizelimit);
	}

	/**
	 * Opens a link. Nothing is dialled until the first call that needs the server.
	 *
	 * @return CfwLdapLink|false
	 */
	function ldap_connect($uri = null, $port = 389)
	{
		$link = new CfwLdapLink(0);
		$reply = cfw_ldap_wire(
			['op' => 'connect', 'id' => 0, 'uri' => (string) ($uri ?? ''), 'port' => (int) $port],
			$link,
		);
		if (!isset($reply['ok'])) {
			return false;
		}
		$link->id = (int) $reply['ok'];
		return $link;
	}

	function ldap_bind($link, $dn = null, $password = null): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(
			[
				'op' => 'bind',
				'id' => $link->id,
				'dn' => (string) ($dn ?? ''),
				'password' => (string) ($password ?? ''),
			],
			$link,
		);
		return !isset($reply['err']);
	}

	function ldap_sasl_bind(
		$link,
		$dn = null,
		$password = null,
		$mech = null,
		$realm = null,
		$authc_id = null,
		$authz_id = null,
		$props = null,
	): bool {
		return cfw_ldap_unsupported(
			$link,
			7,
			'SASL binds are not supported by the drupflare ldap stand-in',
		);
	}

	function ldap_start_tls($link): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(['op' => 'starttls', 'id' => $link->id], $link);
		return !isset($reply['err']);
	}

	function ldap_unbind($link): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(['op' => 'unbind', 'id' => $link->id], $link);
		return !isset($reply['err']);
	}

	function ldap_close($link): bool
	{
		return ldap_unbind($link);
	}

	function ldap_count_entries($link, $result)
	{
		return $result instanceof CfwLdapResult ? count($result->entries) : false;
	}

	function ldap_free_result($result): bool
	{
		return $result instanceof CfwLdapResult;
	}

	/**
	 * @return CfwLdapEntry|false
	 */
	function ldap_first_entry($link, $result)
	{
		if (!($result instanceof CfwLdapResult) || $result->entries === []) {
			return false;
		}
		return new CfwLdapEntry($result, 0);
	}

	/**
	 * @return CfwLdapEntry|false
	 */
	function ldap_next_entry($link, $entry)
	{
		if (
			!($entry instanceof CfwLdapEntry) ||
			!isset($entry->result->entries[$entry->index + 1])
		) {
			return false;
		}
		return new CfwLdapEntry($entry->result, $entry->index + 1);
	}

	function ldap_get_dn($link, $entry)
	{
		if (!($entry instanceof CfwLdapEntry)) {
			return false;
		}
		return (string) ($entry->result->entries[$entry->index]['dn'] ?? '');
	}

	function ldap_get_attributes($link, $entry)
	{
		if (!($entry instanceof CfwLdapEntry)) {
			return false;
		}
		$attrs = (array) ($entry->result->entries[$entry->index]['attributes'] ?? []);
		$out = ['count' => count($attrs)];
		$i = 0;
		foreach ($attrs as $name => $values) {
			$out[$i++] = (string) $name;
			$out[(string) $name] =
				['count' => count((array) $values)] + array_values((array) $values);
		}
		return $out;
	}

	/**
	 * Lists every entry with lowercase attribute names, as ext-ldap does.
	 *
	 * @return array<int|string, mixed>|false
	 */
	function ldap_get_entries($link, $result)
	{
		if (!($result instanceof CfwLdapResult)) {
			return false;
		}
		$out = ['count' => count($result->entries)];
		foreach ($result->entries as $i => $row) {
			$attrs = (array) ($row['attributes'] ?? []);
			$entry = ['dn' => (string) ($row['dn'] ?? ''), 'count' => count($attrs)];
			$j = 0;
			foreach ($attrs as $name => $values) {
				$lower = strtolower((string) $name);
				$entry[$j++] = $lower;
				$entry[$lower] =
					['count' => count((array) $values)] + array_values((array) $values);
			}
			$out[$i] = $entry;
		}
		return $out;
	}

	function ldap_errno($link): int
	{
		return $link instanceof CfwLdapLink ? $link->errno : 0;
	}

	function ldap_error($link): string
	{
		return $link instanceof CfwLdapLink ? $link->error : '';
	}

	/**
	 * @return string
	 */
	function ldap_err2str(int $code): string
	{
		static $text = [
			0 => 'Success',
			1 => 'Operations error',
			2 => 'Protocol error',
			3 => 'Time limit exceeded',
			4 => 'Size limit exceeded',
			5 => 'Compare False',
			6 => 'Compare True',
			7 => 'Authentication method not supported',
			8 => 'Strong(er) authentication required',
			9 => 'Partial results and referral received',
			10 => 'Referral',
			11 => 'Administrative limit exceeded',
			12 => 'Critical extension is unavailable',
			13 => 'Confidentiality required',
			14 => 'SASL bind in progress',
			16 => 'No such attribute',
			17 => 'Undefined attribute type',
			18 => 'Inappropriate matching',
			19 => 'Constraint violation',
			20 => 'Type or value exists',
			21 => 'Invalid syntax',
			32 => 'No such object',
			33 => 'Alias problem',
			34 => 'Invalid DN syntax',
			35 => 'Entry is a leaf',
			36 => 'Alias dereferencing problem',
			47 => 'Proxy Authorization Failure (X)',
			48 => 'Inappropriate authentication',
			49 => 'Invalid credentials',
			50 => 'Insufficient access',
			51 => 'Server is busy',
			52 => 'Server is unavailable',
			53 => 'Server is unwilling to perform',
			54 => 'Loop detected',
			64 => 'Naming violation',
			65 => 'Object class violation',
			66 => 'Operation not allowed on non-leaf',
			67 => 'Operation not allowed on RDN',
			68 => 'Already exists',
			69 => 'Cannot modify object class',
			70 => 'Results too large',
			71 => 'Operation affects multiple DSAs',
			76 => 'Virtual List View error',
			80 => 'Other (e.g., implementation specific) error',
		];
		return $text[$code] ?? 'Unknown error';
	}

	/**
	 * Reads an option. Only the ones this stand-in can answer are set; the rest answer FALSE.
	 *
	 * @param mixed $value
	 *   Set to the option's value when it is known.
	 */
	function ldap_get_option($link, int $option, &$value = null): bool
	{
		$known = true;
		switch ($option) {
			case LDAP_OPT_PROTOCOL_VERSION:
				$value = 3;
				break;
			case LDAP_OPT_REFERRALS:
				$value = 0;
				break;
			case LDAP_OPT_ERROR_NUMBER:
				$value = ldap_errno($link);
				break;
			case LDAP_OPT_DIAGNOSTIC_MESSAGE:
				$value = ldap_error($link);
				break;
			default:
				$known = false;
		}
		return $known;
	}

	/**
	 * Sets an option. A TLS setting that would accept an unverified certificate is refused, and
	 * a limit this stand-in does not enforce is refused rather than taken as honoured.
	 */
	function ldap_set_option($link, int $option, $value): bool
	{
		switch ($option) {
			case LDAP_OPT_PROTOCOL_VERSION:
				return (int) $value === 3;
			case LDAP_OPT_REFERRALS:
				return (int) $value === 0;
			case LDAP_OPT_X_TLS_REQUIRE_CERT:
				return in_array((int) $value, [LDAP_OPT_X_TLS_HARD, LDAP_OPT_X_TLS_DEMAND], true);
			case LDAP_OPT_SERVER_CONTROLS:
			case LDAP_OPT_CLIENT_CONTROLS:
				return $value === [] || $value === null;
			default:
				return false;
		}
	}

	/**
	 * Parses a result: the code and text of the link's last call.
	 */
	function ldap_parse_result(
		$link,
		$result,
		&$errcode,
		&$matcheddn = null,
		&$errmsg = null,
		&$referrals = null,
		&$serverctrls = null,
	): bool {
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$errcode = $link->errno;
		$matcheddn = '';
		$errmsg = $link->error;
		return true;
	}

	function ldap_exop_whoami($link): bool
	{
		return cfw_ldap_unsupported(
			$link,
			2,
			'extended operations are not supported by the drupflare ldap stand-in',
		);
	}

	/**
	 * Escapes a value for a filter, a DN, or both (`flags`), leaving the `ignore` characters alone.
	 * With no flags every character is escaped, as ext-ldap does.
	 */
	function ldap_escape($value, $ignore = '', $flags = 0): string
	{
		$value = (string) $value;
		$ignore = (string) $ignore;
		$flags = (int) $flags;
		$out = '';
		$len = strlen($value);
		for ($i = 0; $i < $len; $i++) {
			$c = $value[$i];
			if (strpos($ignore, $c) !== false) {
				$out .= $c;
				continue;
			}
			$escape =
				$flags === 0 ||
				($flags & LDAP_ESCAPE_FILTER && strpos("*()\\\0", $c) !== false) ||
				($flags & LDAP_ESCAPE_DN && cfw_ldap_dn_special($value, $i));
			$out .= $escape ? sprintf('\\%02x', ord($c)) : $c;
		}
		return $out;
	}

	/** whether the byte at `$i` of a DN value must be escaped (RFC 4514 section 2.4) */
	function cfw_ldap_dn_special(string $value, int $i): bool
	{
		$c = $value[$i];
		if (strpos(",+\"\\<>;=", $c) !== false) {
			return true;
		}
		return ($c === '#' && $i === 0) || ($c === ' ' && ($i === 0 || $i === strlen($value) - 1));
	}

	function ldap_add($link, $dn, $entry): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(
			[
				'op' => 'add',
				'id' => $link->id,
				'dn' => (string) $dn,
				'attrs' => cfw_ldap_attrs($entry),
			],
			$link,
		);
		return !isset($reply['err']);
	}

	function cfw_ldap_modify($link, $dn, array $changes): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(
			['op' => 'modify', 'id' => $link->id, 'dn' => (string) $dn, 'changes' => $changes],
			$link,
		);
		return !isset($reply['err']);
	}

	function ldap_modify($link, $dn, $entry): bool
	{
		return cfw_ldap_modify($link, $dn, cfw_ldap_changes('replace', $entry));
	}

	function ldap_mod_add($link, $dn, $entry): bool
	{
		return cfw_ldap_modify($link, $dn, cfw_ldap_changes('add', $entry));
	}

	function ldap_mod_del($link, $dn, $entry): bool
	{
		return cfw_ldap_modify($link, $dn, cfw_ldap_changes('delete', $entry));
	}

	/**
	 * Applies a batch of modifications; the modtype is ext-ldap's LDAP_MODIFY_BATCH_* constant.
	 */
	function ldap_modify_batch($link, $dn, array $modifications): bool
	{
		$changes = [];
		foreach ($modifications as $mod) {
			$values = array_values(array_map('strval', (array) ($mod['values'] ?? [])));
			$op = match ((int) ($mod['modtype'] ?? 0)) {
				LDAP_MODIFY_BATCH_ADD => 'add',
				LDAP_MODIFY_BATCH_REMOVE => 'delete',
				LDAP_MODIFY_BATCH_REPLACE => 'replace',
				LDAP_MODIFY_BATCH_REMOVE_ALL => 'delete',
				default => null,
			};
			if ($op === null) {
				return cfw_ldap_unsupported($link, 53, 'unknown modtype in ldap_modify_batch');
			}
			$changes[] = [
				'op' => $op,
				'attribute' => (string) ($mod['attrib'] ?? ''),
				'values' => (int) $mod['modtype'] === LDAP_MODIFY_BATCH_REMOVE_ALL ? [] : $values,
			];
		}
		return cfw_ldap_modify($link, $dn, $changes);
	}

	function ldap_delete($link, $dn): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$reply = cfw_ldap_wire(['op' => 'delete', 'id' => $link->id, 'dn' => (string) $dn], $link);
		return !isset($reply['err']);
	}

	function ldap_rename($link, $dn, $newrdn, $newparent, $deleteoldrdn): bool
	{
		if (!($link instanceof CfwLdapLink)) {
			return false;
		}
		$call = [
			'op' => 'modifydn',
			'id' => $link->id,
			'dn' => (string) $dn,
			'newrdn' => (string) $newrdn,
			'deleteold' => (bool) $deleteoldrdn,
		];
		if ($newparent !== null && $newparent !== '') {
			$call['newsuperior'] = (string) $newparent;
		}
		$reply = cfw_ldap_wire($call, $link);
		return !isset($reply['err']);
	}
}
