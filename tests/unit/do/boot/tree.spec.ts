import { describe, expect, it } from 'vitest';
import { CmsHasNoBootError, phasesFor, treeBootFor } from '../../../../src/do/boot/tree';
import { bootDrupalTree } from '../../../../src/drupal/boot';
import { bootJoomlaTree } from '../../../../src/joomla/boot';
import { bootWordpressTree } from '../../../../src/wordpress/boot';

describe('treeBootFor', () => {
	it('answers the Drupal boot for drupal, an absent value and an empty one', () => {
		expect(treeBootFor('drupal')).toBe(bootDrupalTree);
		expect(treeBootFor(undefined)).toBe(bootDrupalTree);
		expect(treeBootFor('')).toBe(bootDrupalTree);
	});

	it('answers the WordPress boot for wordpress, and not the Drupal one', () => {
		expect(treeBootFor('wordpress')).toBe(bootWordpressTree);
		expect(treeBootFor('wordpress')).not.toBe(bootDrupalTree);
	});

	it('answers the Joomla boot for joomla', () => {
		expect(treeBootFor('joomla')).toBe(bootJoomlaTree);
		expect(treeBootFor('joomla')).not.toBe(bootDrupalTree);
	});

	it('names the CMS and refuses it when it has no boot, instead of booting Drupal', () => {
		expect(() => treeBootFor('typo3')).toThrow(CmsHasNoBootError);
		expect(() => treeBootFor('typo3')).toThrow('CMS=typo3 has no boot yet');
	});
});

describe('phasesFor', () => {
	it('keeps every Drupal alarm phase on for drupal, an absent value and an empty one', () => {
		const drupal = { reconcile: true, prefill: true, cron: 'drupal' };
		expect(phasesFor('drupal')).toEqual(drupal);
		expect(phasesFor(undefined)).toEqual(drupal);
		expect(phasesFor('')).toEqual(drupal);
	});

	it('runs no Drupal phase for WordPress and drives WordPress cron instead', () => {
		expect(phasesFor('wordpress')).toEqual({
			reconcile: false,
			prefill: false,
			cron: 'wordpress'
		});
	});

	it('drives Joomla cron through its webcron and runs no Drupal phase for Joomla', () => {
		expect(phasesFor('joomla')).toEqual({ reconcile: false, prefill: false, cron: 'joomla' });
	});

	it('runs nothing for a CMS the table lacks', () => {
		expect(phasesFor('typo3')).toEqual({ reconcile: false, prefill: false, cron: 'none' });
	});
});
