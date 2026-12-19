// Run only when regenerating the protocol description at a new upstream pin.
// Record algebraic expressions and lookup entries, never trace or proof values.
use cairo_air::{components::*, relations};
use serde_json::{json, Value};
use stwo_prover::constraint_framework::{
    expr::{BaseExpr as B, ExprEvaluator, ExtExpr as E},
    preprocessed_columns::PreProcessedColumnId,
    EvalAtRow, FrameworkEval, Relation, RelationEntry,
};
#[derive(Default)]
struct Record {
    expr: ExprEvaluator,
    cols: usize,
    entries: Vec<Value>,
    rules: Vec<Value>,
    pair: bool,
}
fn b(v: &B) -> Value {
    match v {
        B::Param(s) => json!(s),
        B::Const(c) => json!(c.0),
        B::Add(l, r) => json!(["+", b(l), b(r)]),
        B::Sub(l, r) => json!(["-", b(l), b(r)]),
        B::Mul(l, r) => json!(["*", b(l), b(r)]),
        B::Neg(l) => json!(["-", 0, b(l)]),
        _ => panic!("{v:?}"),
    }
}
fn e(v: &E) -> Value {
    match v {
        E::SecureCol(ps) => {
            assert!(ps[1..].iter().all(|x| b(x) == 0));
            b(&ps[0])
        }
        E::Const(q) => {
            let limbs = q.to_m31_array();
            assert!(limbs[1..].iter().all(|v| v.0 == 0));
            json!(limbs[0].0)
        }
        E::Neg(l) => json!(["-", 0, e(l)]),
        E::Add(l, r) => json!(["+", e(l), e(r)]),
        E::Sub(l, r) => json!(["-", e(l), e(r)]),
        E::Mul(l, r) => json!(["*", e(l), e(r)]),
        _ => panic!("{v:?}"),
    }
}
impl EvalAtRow for Record {
    type F = B;
    type EF = E;
    fn next_interaction_mask<const N: usize>(&mut self, t: usize, m: [isize; N]) -> [B; N] {
        assert!(t == 1 && m == [0; N] && N == 1);
        self.cols += 1;
        std::array::from_fn(|_| B::Param(format!("t{}", self.cols - 1)))
    }
    fn get_preprocessed_column(&mut self, column: PreProcessedColumnId) -> B {
        B::Param(column.id)
    }
    fn add_intermediate(&mut self, x: B) -> B {
        self.expr.add_intermediate(x)
    }
    fn add_constraint<G>(&mut self, g: G)
    where
        E: From<G>,
    {
        self.rules.push(e(&E::from(g)))
    }
    fn combine_ef(_: [B; 4]) -> E {
        unreachable!()
    }
    fn add_to_relation<R: Relation<B, E>>(&mut self, entry: RelationEntry<'_, B, E, R>) {
        self.expr.add_to_relation(entry);
        let f = self.expr.logup.fracs.last().unwrap();
        let E::Param(name) = &f.denominator else {
            panic!()
        };
        let E::Sub(acc, z) = &self.expr.ext_intermediates[name] else {
            panic!()
        };
        let E::Param(key) = z.as_ref() else { panic!() };
        let mut args = vec![];
        let mut tail = acc.as_ref();
        while let E::Add(l, r) = tail {
            let E::Mul(_, x) = r.as_ref() else { panic!() };
            args.push(e(x));
            tail = l;
        }
        args.reverse();
        self.entries.push(json!([
            key.strip_suffix("_z").unwrap(),
            e(&f.numerator),
            args
        ]));
        self.expr.logup.is_finalized = true;
    }
    fn finalize_logup_in_pairs(&mut self) {
        self.pair = true;
    }
    fn finalize_logup(&mut self) {}
}
fn record(name: &str, eval: impl FrameworkEval) {
    let r = eval.evaluate(Record::default());
    let vars = r
        .expr
        .intermediates
        .iter()
        .map(|(k, v)| (k.clone(), b(v)))
        .collect::<std::collections::BTreeMap<_, _>>();
    println!(
        "{}",
        json!([name, r.cols, r.pair, vars, r.rules, r.entries])
    );
}
fn main() {
    // GENERATED
}
