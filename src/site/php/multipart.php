<?php

/**
 * Reads a multipart/form-data body, because no POST SAPI fills $_POST and $_FILES here.
 *
 * Each file part is written to a temp path that is also a key of `uploads`, which is what a CMS
 * shim accepts in place of is_uploaded_file(). A part over the size limit gets UPLOAD_ERR_INI_SIZE
 * and no file, which is the error the CMSs word for it.
 *
 * @return array
 *   `post` (the text fields), `files` (the $_FILES entries by field name) and `uploads` (temp paths).
 */
function cfw_parse_multipart(string $body, string $contentType): array
{
	$out = ['post' => [], 'files' => [], 'uploads' => []];
	if (
		$body === '' ||
		!preg_match('/^multipart\/form-data;.*boundary="?([^";]+)"?/i', $contentType, $match)
	) {
		return $out;
	}
	$pairs = [];
	foreach (explode('--' . $match[1], $body) as $part) {
		$split = strpos($part, "\r\n\r\n");
		if ($split === false) {
			continue;
		}
		$head = substr($part, 0, $split);
		$value = substr($part, $split + 4);
		if (substr($value, -2) === "\r\n") {
			$value = substr($value, 0, -2);
		}
		if (!preg_match('/content-disposition:[^\r\n]*\sname="([^"]*)"/i', $head, $name)) {
			continue;
		}
		if (!preg_match('/\sfilename="([^"]*)"/i', $head, $file)) {
			$pairs[] = urlencode($name[1]) . '=' . urlencode($value);
			continue;
		}
		// php hands a script only the base name of the client's filename, with no NUL
		$base = basename(str_replace(['\\', "\0"], ['/', ''], $file[1]));
		// a file field left empty arrives as filename="" and is no upload
		if ($base === '' || $base === '.' || $base === '..') {
			$out['files'][$name[1]] = [
				'name' => '',
				'type' => '',
				'tmp_name' => '',
				'error' => UPLOAD_ERR_NO_FILE,
				'size' => 0,
			];
			continue;
		}
		$type = preg_match('/content-type:\s*([^\r\n;]+)/i', $head, $kind)
			? trim($kind[1])
			: 'application/octet-stream';
		$entry = [
			'name' => $base,
			'type' => $type,
			'tmp_name' => '',
			'error' => UPLOAD_ERR_OK,
			'size' => strlen($value),
		];
		// an upload is buffered whole, so this is also the most it will store
		if (strlen($value) > 10485760) {
			$entry['error'] = UPLOAD_ERR_INI_SIZE;
			$entry['size'] = 0;
		} else {
			$tmp = tempnam(sys_get_temp_dir(), 'cfwup');
			if ($tmp === false || file_put_contents($tmp, $value) === false) {
				$entry['error'] = UPLOAD_ERR_CANT_WRITE;
			} else {
				$tmp = realpath($tmp) ?: $tmp;
				$out['uploads'][$tmp] = true;
				$entry['tmp_name'] = $tmp;
			}
		}
		$out['files'][$name[1]] = $entry;
	}
	if ($pairs !== []) {
		parse_str(implode('&', $pairs), $out['post']);
	}
	return $out;
}
