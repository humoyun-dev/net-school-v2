# restore-check.sh va data-check.sh uchun PG vositasi: host’dagi yoki RESTORE_CHECK_DOCKER_NETWORK ichidagi postgres:17.
# Sozlamalar restore-check.sh boshida tushuntirilgan. Faqat `source` qilinadi.
pg() {
  local tool=$1
  shift
  if [ -z "${RESTORE_CHECK_DOCKER_NETWORK:-}" ]; then
    command "$tool" "$@"
    return
  fi
  local ca=()
  [ -z "${PGSSLROOTCERT:-}" ] || ca=(-v "$PGSSLROOTCERT:/ca.pem:ro" -e PGSSLROOTCERT=/ca.pem)
  docker run --rm -i --network "$RESTORE_CHECK_DOCKER_NETWORK" ${ca[@]+"${ca[@]}"} \
    ${PGSSLMODE:+-e "PGSSLMODE=$PGSSLMODE"} ${PGPASSWORD:+-e PGPASSWORD} "${RESTORE_CHECK_PG_IMAGE:-postgres:17}" "$tool" "$@"
}
