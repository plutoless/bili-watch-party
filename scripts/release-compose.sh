# Shared by the deployment launcher and its isolated Linux Compose fixture.
pin_release_image() {
  # A literal reference survives release-variable changes during later Compose replay.
  printf 'services:\n  app:\n    image: %s\n' "$1" >compose.image.yaml
  compose+=(-f compose.image.yaml)
}

activate_services() {
  "$@" up -d --no-build --pull never --force-recreate --wait --wait-timeout 60
}
