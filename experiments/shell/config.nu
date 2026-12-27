$env.config.hooks.display_output = {|| if (($in | describe) =~ '^(table|record|list)') { to nuon } else { $in } }
