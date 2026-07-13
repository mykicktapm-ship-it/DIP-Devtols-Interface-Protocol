# Профиль глубокой изоляции AppSec-стенда
noprofile
caps.drop all
seccomp
netfilter
noroot

# Ограничение видимости ФС рабочей папкой стенда
private=/home/chikagowap/firejail2

# Разрешения для графики X11 и общей памяти
whitelist /tmp/.X11-unix
whitelist /dev/dri
whitelist /dev/shm

nogroups
nonewprivs
nosuid
notv
protocol unix,inet,inet6
