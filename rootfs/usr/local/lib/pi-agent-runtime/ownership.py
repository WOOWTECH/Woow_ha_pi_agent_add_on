"""Move only the private add-on data tree from root to the fixed runtime user.

Run before any user service starts. No credential reads, copying, chmod, mount
traversal or symlink following. A complete validation pass precedes changes;
interrupted ownership changes can safely be resumed at the next boot.
"""
import os
from pathlib import Path
import re
import stat
import sys

UID = GID = 1000
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def mounts():
    def unescape(value):
        return re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), value)
    return {unescape(line.split()[4]) for line in Path('/proc/self/mountinfo').read_text().splitlines()}


def open_directory(path):
    path = Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('noncanonical_path')
    fd = os.open('/', DIR_FLAGS)
    try:
        for part in path.parts[1:]:
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def migrate(data=Path('/data/pi-agent'), *, mountpoints=None):
    data = Path(data)
    mounted = mounts() if mountpoints is None else mountpoints
    if any(str(point).startswith(str(data) + '/') or str(point) == str(data) for point in mounted):
        raise ValueError('nested_mount')
    root = open_directory(data)
    device = os.fstat(root).st_dev
    counts = {'visited': 0, 'changed': 0}
    inventory, changed_inodes = {}, set()

    def check(info, *, directory=False):
        if info.st_dev != device:
            raise ValueError('different_device_mount')
        if info.st_uid not in (0, UID) or info.st_gid not in (0, GID):
            raise ValueError('unexpected_owner')
        if info.st_mode & (stat.S_ISUID | stat.S_ISGID):
            raise ValueError('privileged_mode')

    def change(fd, apply):
        info = os.fstat(fd)
        check(info, directory=stat.S_ISDIR(info.st_mode))
        key = (info.st_dev, info.st_ino)
        if not stat.S_ISDIR(info.st_mode):
            expected = inventory[key]
            if info.st_nlink != expected['links']:
                raise ValueError('hardlink_changed')
            if key in changed_inodes:
                return
            changed_inodes.add(key)
        if apply:
            counts['visited'] += 1
            if (info.st_uid, info.st_gid) != (UID, GID):
                os.fchown(fd, UID, GID)
                counts['changed'] += 1

    def walk(fd, apply, depth=0):
        if depth > 128:
            raise ValueError('depth_bound')
        check(os.fstat(fd), directory=True)
        for name in os.listdir(fd):
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            # Symlinks keep their inode and target. A link to /share or /config
            # confers only the access that the service user already has there.
            if stat.S_ISLNK(info.st_mode):
                continue
            if stat.S_ISSOCK(info.st_mode) and depth == 0 and name in ('paseo-ha.sock', 'omnigent-ha.sock'):
                continue  # the bridge safely replaces its own stale socket
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise ValueError('special_file')
            check(info, directory=stat.S_ISDIR(info.st_mode))
            flags = DIR_FLAGS if stat.S_ISDIR(info.st_mode) else os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            child = os.open(name, flags, dir_fd=fd)
            try:
                current = os.fstat(child)
                if (current.st_dev, current.st_ino, current.st_mode) != (info.st_dev, info.st_ino, info.st_mode):
                    raise ValueError('entry_changed')
                if stat.S_ISDIR(current.st_mode):
                    walk(child, apply, depth + 1)
                elif apply:
                    change(child, True)
                else:
                    key = (current.st_dev, current.st_ino)
                    group = inventory.setdefault(key, {'links': current.st_nlink, 'seen': 0})
                    if group['links'] != current.st_nlink:
                        raise ValueError('hardlink_changed')
                    group['seen'] += 1
            finally:
                os.close(child)
        change(fd, apply)

    try:
        walk(root, False)
        # Every link must be accounted for inside this private tree, including
        # same-device aliases. Never chown an inode with an unseen outside link.
        if any(group['seen'] != group['links'] for group in inventory.values()):
            raise ValueError('external_or_unknown_hardlink')
        walk(root, True)
    finally:
        os.close(root)
    return counts


if __name__ == '__main__':
    try:
        if os.getuid() != 0:
            raise ValueError('bootstrap_requires_root')
        counts = migrate()
        print('pi-agent ownership: validated private data; runtime uid=1000; changed=' + str(counts['changed']))
    except (OSError, ValueError) as error:
        # Filenames and exception messages can contain private data.
        code = str(error) if isinstance(error, ValueError) else 'filesystem_refused'
        print('pi-agent ownership refused (' + code + '); runtime remains stopped; see NONROOT_RUNTIME.md', file=sys.stderr)
        raise SystemExit(1)
