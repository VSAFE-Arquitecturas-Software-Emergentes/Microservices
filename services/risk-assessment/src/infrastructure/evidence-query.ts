// The replay filters by publication time before computing the same features as online inference.
export function evidenceQuery(replay = false) {
  return `WITH ${replay ? 'evidence_incidents AS (SELECT * FROM pg_temp.study_incidents WHERE published_at<=$2::timestamptz),' : ''}
    route AS (SELECT ST_GeomFromGeoJSON($1)::geography AS g),
    relevant AS (
      SELECT e.* FROM evidence_incidents e,route r
      WHERE e.observed_at<=$2::timestamptz AND e.valid_until>$2::timestamptz
        AND ($3::boolean OR NOT e.demo) AND ST_DWithin(e.location,r.g,200)
    )
    SELECT count(*)::int AS samples,
      count(*) FILTER(WHERE category IN ('THEFT','ASSAULT'))::int AS severe,
      count(*) FILTER(WHERE observed_at>$2::timestamptz-interval '2 hours')::int AS recent,
      (SELECT count(*)::float/(SELECT GREATEST(ST_NPoints(g::geometry)-1,1) FROM route)
       FROM route, LATERAL generate_series(1,ST_NPoints(g::geometry)-1) AS s
       WHERE EXISTS (SELECT 1 FROM relevant e WHERE ST_DWithin(e.location,
         ST_MakeLine(ST_PointN(g::geometry,s),ST_PointN(g::geometry,s+1))::geography,200))) AS coverage
    FROM relevant`;
}
