#!/bin/sh
# NetworkManager dispatcher hook (installed by the `tether` step as
# /etc/NetworkManager/dispatcher.d/50-studiobox-tether, linked into pre-up.d):
# a port that comes up with the studiobox-tether profile (a USB-tethered phone)
# joins the firewall's set, so only the stream and what it needs go out over
# it (see /etc/studiobox/tether.nft). pre-up: before the first packet.
#
#   50-studiobox-tether <iface> <action>     (CONNECTION_ID from NetworkManager)
[ "${CONNECTION_ID:-}" = studiobox-tether ] || exit 0
NFT=/usr/sbin/nft
case "$2" in
  pre-up | up)
    $NFT list table inet studiobox_tether >/dev/null 2>&1 || $NFT -f /etc/studiobox/tether.nft
    $NFT add element inet studiobox_tether ifs "{ $1 }"
    ;;
  pre-down | down)
    $NFT delete element inet studiobox_tether ifs "{ $1 }" 2>/dev/null
    ;;
esac
exit 0
