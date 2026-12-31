import { SecureColumnByCoords as Column } from '../../packages/core/src/fields/secure_columns';
import { P4 } from '../../packages/core/src/fields/qm31';
import { vectors, secure, limbs, type Words } from './vectors';

vectors('securecolumn', P4, 10, {
  set_and_at({ index, value }: { index: number; value: Words }) {
    const column = Column.zeros(10);
    column.set(index, secure(value));
    return limbs(column.at(index));
  },
  is_empty: ({ column_size }: { column_size: number }) => Column.zeros(column_size).is_empty(),
  len: ({ column_size }: { column_size: number }) => Column.zeros(column_size).len(),
  to_vec({ column_values }: { column_values: Words[] }) {
    const column = Column.zeros(column_values.length);
    column_values.forEach((v, i) => column.set(i, secure(v)));
    return column.to_vec().map(limbs);
  },
  from_iter: ({ input_values }: { input_values: Words[] }) => Column.from(input_values.map(secure)).to_vec().map(limbs),
});
