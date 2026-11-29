// The newest poll of a charge still open (atto/19), shared by the dashboard and the manual
// charge check (atto/43) so both say "charging" under the same rule. A charge counts as open
// only while no later reading exists (a later one means it ended, or the poll was missed) and
// no finished session with the same start has landed.
//
// Bind ?1 = user id, ?2 = vehicle id.
export const OPEN_CHARGE_SQL = `select * from charge_progress p where user_id = ?1 and vehicle_id = ?2
               and not exists (select 1 from charging_sessions s
                               where s.user_id = p.user_id and s.vehicle_id = p.vehicle_id
                                 and s.started_at = p.started_at)
               and not exists (select 1 from range_observations r
                               where r.user_id = p.user_id and r.vehicle_id = p.vehicle_id
                                 and r.observed_at > p.observed_at)
             order by observed_at desc limit 1`
