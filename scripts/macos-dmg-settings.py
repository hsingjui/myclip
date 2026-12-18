# dmgbuild executes this file via exec() and provides `defines`.
files = [defines["app"]]  # noqa: F821
symlinks = {"Applications": "/Applications"}
format = "UDZO"
filesystem = "APFS"

background = "builtin-arrow"
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False

window_rect = ((100, 100), (600, 340))
icon_size = 104
text_size = 13
icon_locations = {"MyClip.app": (155, 155), "Applications": (445, 155)}
