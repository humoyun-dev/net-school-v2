package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

// parse Node `util.parseArgs({strict: true})`, faqat satrli parametrlar: `--nom qiymat` yoki `--nom=qiymat`, oxirgisi
// ustun. Xato matnlari Node’niki. secret (campus-join) bo‘lsa berilgan argument (noma’lum parametr nomi ham — unga token
// yopishib qolishi mumkin) qaytarilmaydi.
func parse(args []string, secret bool, names ...string) (map[string]string, error) {
	positional := func(arg string) error {
		if secret {
			return errors.New("Unexpected argument. This command does not take positional arguments")
		}
		return fmt.Errorf("Unexpected argument '%s'. This command does not take positional arguments", arg)
	}
	values := map[string]string{}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--":
			if i+1 < len(args) {
				return nil, positional(args[i+1])
			}
			return values, nil
		case len(arg) < 2 || arg[0] != '-':
			return nil, positional(arg)
		}
		option, value, inline := strings.Cut(arg, "=")
		name, long := strings.CutPrefix(option, "--")
		if !long {
			option = arg[:2]
		}
		if !long || !slices.Contains(names, name) {
			if secret {
				return nil, errors.New("Unknown option")
			}
			return nil, fmt.Errorf("Unknown option '%s'", option)
		}
		if !inline {
			if i+1 == len(args) {
				return nil, fmt.Errorf("Option '%s <value>' argument missing", option)
			}
			i++
			if value = args[i]; len(value) > 1 && value[0] == '-' {
				return nil, fmt.Errorf("Option '%[1]s' argument is ambiguous.\nDid you forget to specify the option argument for '%[1]s'?\n"+
					"To specify an option argument starting with a dash use '%[1]s=-XYZ'.", option)
			}
		}
		values[name] = value
	}
	return values, nil
}
