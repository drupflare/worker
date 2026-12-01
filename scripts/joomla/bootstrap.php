<?php

// prepended to every Joomla CLI process: the host stub, then the bridge driver in Composer's loader
require_once __DIR__ . '/../wp/stub.php';
$root = getenv('CFW_JOOMLA_ROOT');
require getenv('DRUPFLARE_SRC_DIR') . '/src/Joomla/autoload.php';
