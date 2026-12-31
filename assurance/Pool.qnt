module Pool {
  // Three worker lanes and their coordinator. A failure poisons the pool.
  val lanes = Set(0, 1, 2, 3)
  var pending: Set[int]
  var done: Set[int]
  var phase: str
  var failed: bool
  action init = all { pending' = Set(), done' = Set(), phase' = "idle", failed' = false }
  action dispatch = all {
    phase == "idle", pending' = lanes, done' = Set(), phase' = "busy", failed' = failed
  }
  action ack = {
    nondet i = pending.oneOf()
    nondet error = Set(true, false).oneOf()
    all {
      phase == "busy", pending' = pending.exclude(Set(i)), done' = done.union(Set(i)),
      failed' = (failed or error), phase' = phase
    }
  }
  action finish = all {
    phase == "busy", pending == Set(), phase' = if (failed) "broken" else "idle",
    pending' = pending, done' = done, failed' = failed
  }
  action close = all {
    phase != "busy", phase' = "closed", pending' = pending, done' = done, failed' = failed
  }
  action step = any { dispatch, ack, finish, close }
  val safe = all {
    pending.intersect(done) == Set(),
    phase == "busy" implies pending.union(done) == lanes,
    phase != "busy" implies pending == Set(),
    phase == "idle" implies not(failed)
  }
}
