import { describe, it, expect } from 'vitest';
import { QM31 } from '../../src/fields/qm31';
import { fixedMaskPoints, shiftedMaskPoints } from '../../src/air/mask';
import { CirclePoint } from '../../src/circle';
import { CanonicCoset } from '../../src/poly/circle/canonic';
import type { ColumnVec } from '../../src/fri';

const point = CirclePoint.get_point(1234n);
const domain = CanonicCoset.new(2);

describe('Air Mask Module', () => {
  describe('fixedMaskPoints', () => {
    it('should return the same point for all mask items when all are zero', () => {
      const mask: ColumnVec<number[]> = [
        [0, 0], // Column 0: two mask items, both zero
        [0],    // Column 1: one mask item, zero
        []      // Column 2: no mask items
      ];
      
      const result = fixedMaskPoints(mask, point);
      
      expect(result).toHaveLength(3);
      expect(result[0]).toHaveLength(2);
      expect(result[1]).toHaveLength(1);
      expect(result[2]).toHaveLength(0);
      
      // All returned points should be the same as the input point
      expect(result[0]![0]).toBe(point);
      expect(result[0]![1]).toBe(point);
      expect(result[1]![0]).toBe(point);
    });

    it('should handle empty mask', () => {
      const mask: ColumnVec<number[]> = [];
      
      const result = fixedMaskPoints(mask, point);
      
      expect(result).toHaveLength(0);
    });

    it('should handle mask with empty columns', () => {
      const mask: ColumnVec<number[]> = [[], [], []];
      
      const result = fixedMaskPoints(mask, point);
      
      expect(result).toHaveLength(3);
      expect(result[0]).toHaveLength(0);
      expect(result[1]).toHaveLength(0);
      expect(result[2]).toHaveLength(0);
    });

    it('should throw error when mask contains non-zero items', () => {
      const mask: ColumnVec<number[]> = [
        [0, 1], // Contains non-zero item
        [0]
      ];
      
      expect(() => {
        fixedMaskPoints(mask, point);
      }).toThrow('fixedMaskPoints: expected all mask items to be 0, but found: [0, 1]');
    });

    it('should throw error when mask contains only non-zero items', () => {
      const mask: ColumnVec<number[]> = [
        [1, 2, 3]
      ];
      
      expect(() => {
        fixedMaskPoints(mask, point);
      }).toThrow('fixedMaskPoints: expected all mask items to be 0, but found: [1, 2, 3]');
    });

    it('should provide clear error messages with sorted unique items', () => {
      const mask: ColumnVec<number[]> = [
        [3, 1, 2, 1, 0] // Duplicates and unsorted
      ];
      
      expect(() => {
        fixedMaskPoints(mask, point);
      }).toThrow('fixedMaskPoints: expected all mask items to be 0, but found: [0, 1, 2, 3]');
    });
  });

  describe('shiftedMaskPoints', () => {
    it('should return shifted points for valid mask items', () => {
      const mask: ColumnVec<number[]> = [
        [0, 1],    // Column 0: mask items 0 and 1 (domain size 4)
        [0],       // Column 1: mask item 0 (domain size 4)
        [0, 2]     // Column 2: mask items 0, 2 (domain size 4)
      ];
      
      const domains = [domain, domain, domain];
      
      const result = shiftedMaskPoints(mask, domains, point);
      expect(result[0]![1]).toEqual(point.add(domain.at(1).intoEf(QM31.from)));
      
      expect(result).toHaveLength(3);
      expect(result[0]).toHaveLength(2);
      expect(result[1]).toHaveLength(1);
      expect(result[2]).toHaveLength(2);
    });

    it('should handle empty mask columns', () => {
      const mask: ColumnVec<number[]> = [
        [],  // Empty column
        [0], // Non-empty column
        []   // Empty column
      ];
      
      const domains = [domain, domain, domain];
      
      const result = shiftedMaskPoints(mask, domains, point);
      
      expect(result).toHaveLength(3);
      expect(result[0]).toHaveLength(0);
      expect(result[1]).toHaveLength(1);
      expect(result[2]).toHaveLength(0);
    });

    it('should throw error when mask and domains lengths mismatch', () => {
      const mask: ColumnVec<number[]> = [
        [0], [0]  // 2 columns
      ];
      const shortDomains = [domain]; // 1 domain
      
      expect(() => {
        shiftedMaskPoints(mask, shortDomains, point);
      }).toThrow('shiftedMaskPoints: mask length (2) must match domains length (1)');
    });

    it('should throw error when mask item is out of domain bounds', () => {
      const mask: ColumnVec<number[]> = [
        [5] // Item 5 is out of bounds for domain size 4
      ];
      
      expect(() => {
        shiftedMaskPoints(mask, [domain], point);
      }).toThrow('shiftedMaskPoints: mask item 5 out of bounds for domain of size 4 at column 0');
    });

    it('should throw error when mask item is negative', () => {
      const mask: ColumnVec<number[]> = [
        [-1] // Negative item
      ];
      
      expect(() => {
        shiftedMaskPoints(mask, [domain], point);
      }).toThrow('shiftedMaskPoints: mask item -1 out of bounds for domain of size 4 at column 0');
    });

    it('should handle boundary mask items correctly', () => {
      const mask: ColumnVec<number[]> = [
        [0, 3], // 0 and 3 are valid for domain size 4 (0-3)
        [0, 1]  // 0 and 1 are valid for domain size 4 (0-3)
      ];
      
      const result = shiftedMaskPoints(mask, [domain, domain], point);
      
      expect(result).toHaveLength(2);
      expect(result[0]).toHaveLength(2);
      expect(result[1]).toHaveLength(2);
    });
  });

  describe('Integration and Edge Cases', () => {
    it('should handle mixed empty and non-empty masks', () => {
      // Test fixedMaskPoints with mixed empty columns
      const fixedMask: ColumnVec<number[]> = [[], [0, 0], []];
      const fixedResult = fixedMaskPoints(fixedMask, point);
      
      expect(fixedResult).toHaveLength(3);
      expect(fixedResult[0]).toHaveLength(0);
      expect(fixedResult[1]).toHaveLength(2);
      expect(fixedResult[2]).toHaveLength(0);
      
      // Test shiftedMaskPoints with mixed empty columns
      const shiftedMask: ColumnVec<number[]> = [[], [0, 1], []];
      const domains = [domain, domain, domain];
      const shiftedResult = shiftedMaskPoints(shiftedMask, domains, point);
      
      expect(shiftedResult).toHaveLength(3);
      expect(shiftedResult[0]).toHaveLength(0);
      expect(shiftedResult[1]).toHaveLength(2);
      expect(shiftedResult[2]).toHaveLength(0);
    });

    it('should handle extreme mask sizes', () => {
      // Test with large domain
      const largeDomain = CanonicCoset.new(10);
      
      const mask: ColumnVec<number[]> = [[0, 512, 1023]]; // Boundary values
      
      const result = shiftedMaskPoints(mask, [largeDomain], point);
      
      expect(result).toHaveLength(1);
      expect(result[0]).toHaveLength(3);
    });
  });
}); 